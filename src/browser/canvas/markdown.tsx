import { memo, useLayoutEffect, useRef } from "react";
import { DirectChatMarkdown } from "../direct-chat/markdown.js";

export function pageLink(project: string, slug: string, option?: string) {
  const params = new URLSearchParams({project});
  if (option) params.set("option", option);
  return "/canvas/" + encodeURIComponent(slug) + "?" + params;
}

export const Preview = memo(function Preview({text, project}: {text:string; project:string}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = ref.current!;
    if (root.querySelector("table")) {
      void import("./tables.js").then(({ enhanceTables }) => {
        if (ref.current === root) enhanceTables(root);
      }).catch(() => { /* The original Markdown table remains readable. */ });
    }
    const walker = document.createTreeWalker(ref.current!, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (node.data.includes("[[") && !node.parentElement?.closest("code, pre, a, button")) nodes.push(node);
    }
    for (const node of nodes) {
      const parts: (string | Node)[] = [];
      let start = 0;
      for (const match of node.data.matchAll(/\[\[\s*([a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?)\s*(?:\|([^\]\n]{1,200}))?\]\]/g)) {
        const link = document.createElement("a");
        const slug = match[1]!;
        link.href = /^rm-[1-9][0-9]{0,9}$/.test(slug) ? "/roadmap/" + slug : pageLink(project, slug);
        link.textContent = match[2]?.trim() || slug;
        parts.push(node.data.slice(start, match.index), link);
        start = match.index! + match[0].length;
      }
      if (start) node.replaceWith(...parts, node.data.slice(start));
    }
  }, [text, project]);
  return <div ref={ref} key={project + text} className="cv-document">
    {text.trim() ? <DirectChatMarkdown text={text} /> : <p role="status">Nothing written yet.</p>}
  </div>;
});
