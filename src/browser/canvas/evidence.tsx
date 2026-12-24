import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PageRead } from "../../contracts/canvas-page.js";
import { pageCitations, type PageEvidence } from "../../contracts/page-citations.js";
import { KButton, KLinkButton } from "../ui/kit/index.js";
import { DiffRows, section } from "./changes.js";
import { Preview } from "./markdown.js";
import { pageRequest } from "./page-drafts.js";

// Keep labels out of the Markdown parser (including table splitting, URL recognition and wiki links).
export function CitedPreview({ detail, option, open }: {
  detail: PageRead; option: string; open: (index: number, trigger: HTMLElement) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const body = detail.page.body;
  const marked = useMemo(() => {
    const refs = pageCitations(body);
    const prefix = "TR" + crypto.getRandomValues(new Uint32Array(4)).join("");
    let text = body;
    for (let n = refs.length - 1; n >= 0; n--) {
      const ref = refs[n]!;
      text = text.slice(0,ref.start) + prefix + n + "Z" + text.slice(ref.end);
    }
    return { text, prefix, refs };
  }, [body]);
  const text = section(marked.text, option);
  useLayoutEffect(() => {
    const walker = document.createTreeWalker(root.current!, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) if (walker.currentNode.textContent?.includes(marked.prefix)) nodes.push(walker.currentNode as Text);
    const pattern = new RegExp(marked.prefix + "([0-9]+)Z","g");
    for (const node of nodes) {
      const parts: (string | Node)[] = [];
      let start = 0;
      for (const match of node.data.matchAll(pattern)) {
        const index = Number(match[1]);
        const ref = marked.refs[index]!;
        const link = document.createElement("button");
        link.type = "button";
        link.className = "cv-citation";
        link.textContent = ref.label;
        link.dataset.citation = String(index);
        parts.push(node.data.slice(start,match.index), node.parentElement?.closest("pre,code,a,button")
          ? body.slice(ref.start,ref.end) : link);
        start = match.index! + match[0].length;
      }
      node.replaceWith(...parts,node.data.slice(start));
    }
  }, [text, marked, body, detail.project.id]);
  return <div ref={root} onClick={event => {
    const target = event.target;
    if (target instanceof HTMLButtonElement && target.dataset.citation) open(Number(target.dataset.citation), target);
  }}><Preview text={text} project={detail.project.id} /></div>;
}

const localTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function duration(seconds: number) {
  return seconds < 60 ? seconds + " sec" : Math.round(seconds / 60) + " min";
}

export default function Evidence({ detail, index, unavailable }: { detail: PageRead; index: number; unavailable: () => void }) {
  const [part, select] = useState(0);
  const [item, show] = useState<PageEvidence | null>();
  const [attempt, retry] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const scope = useRef("");
  const external = useRef(false);
  async function load(tab?: Window) {
    pending.current?.abort();
    const request = new AbortController();
    const { signal } = request;
    pending.current = request;
    external.current = !!tab;
    show(undefined);
    const read = async (evidence: string) => {
      const query = new URLSearchParams({ project: detail.project.id, digest: detail.page.digest, evidence });
      const result = await pageRequest("/engine/canvas/pages/" + encodeURIComponent(detail.page.slug) + "?" + query, { signal, cache: "no-store" });
      signal.throwIfAborted();
      if (!result.ok) {
        if ([401,403,404].includes(result.status) || result.type === "opaqueredirect") unavailable();
        throw Error();
      }
      const value = await result.json();
      signal.throwIfAborted();
      return value;
    };
    try {
      const { scope: current } = await read("capabilities");
      if (signal.aborted || !/^[a-f0-9]{64}$/.test(current)) throw Error();
      if (scope.current && scope.current !== current) { unavailable(); throw Error(); }
      scope.current = current;
      const result = await read(current + "." + index + ":" + part);
      const next: PageEvidence | null = result.items[0];
      if (!next?.kind || signal.aborted || result.items.length !== 1) throw Error();
      if (tab) {
        if (next.kind !== "pr" || item?.kind !== "pr" || next.url !== item.url || !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(next.url)) throw Error();
        tab.location.replace(next.url);
      }
      if (!document.hidden) show(next);
    } catch {
      tab?.close();
      if (!signal.aborted) show(null);
    } finally { if (pending.current === request) external.current = false; }
  }
  useLayoutEffect(() => {
    void load();
    const resume = () => {
      if (document.hidden) { if (!external.current) pending.current?.abort(); show(undefined); }
      else void load();
    };
    document.addEventListener("visibilitychange",resume);
    return () => { pending.current?.abort(); document.removeEventListener("visibilitychange",resume); };
  }, [part,attempt]);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; },[part]);
  return <div className="cv-body" tabIndex={0} ref={scroll}><div className="cv-paper cv-history">
    {item === undefined ? <p role="status">Opening…</p> : !item ? <>
      <p role="status">This item is unavailable.</p>
      <KButton label="Try again" onClick={() => retry(attempt + 1)} />
    </> : <>
      <h2 className="cv-title"><bdi>{item.title}</bdi></h2>
      {item.kind === "run" && <>
        <p>{item.status}</p>
        <p className="cv-time">{localTime.format(item.finishedAt)} · {duration(item.durationSeconds)}</p>
        <KLinkButton label="Open task" href={`/t/${encodeURIComponent(item.task)}`} />
      </>}
      {item.kind === "check" && <>
        <code>{item.command}</code>
        {item.exitCode !== undefined && <p>Exit code {item.exitCode}</p>}
        {item.status && <p>{item.status}</p>}
      </>}
      {item.kind === "file" && (item.lines.length ? <DiffRows lines={item.lines} size={item.lines.length} /> :
        <p>No line changes to show.</p>)}
      {item.shortened && <p>Only part of this item is available.</p>}
      {item.kind === "pr" && <><p>{item.status}</p><KButton label="Open on GitHub" onClick={() => {
        const tab = window.open("about:blank", "_blank");
        if (tab) { tab.opener = null; void load(tab); }
        else show(null);
      }} /></>}
      {item.kind === "file" && item.parts > 1 && <>
        <p>Part {part + 1} of {item.parts}</p>
        {part > 0 && <KButton label="Previous part" onClick={() => select(part - 1)} />}
        {part + 1 < item.parts && <KButton label="Next part" onClick={() => select(part + 1)} />}
      </>}
      {item.commit && <details><summary>Details</summary>Commit <code>{item.commit}</code></details>}
    </>}
  </div></div>;
}
