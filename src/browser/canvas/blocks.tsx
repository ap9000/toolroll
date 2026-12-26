import { useLayoutEffect, useRef, useState } from "react";
import type { PageBlockCapabilities, PageBlocks, PageRead } from "../../contracts/canvas-page.js";
import { checkedBlocks, parsePageBlocks } from "../../contracts/page-blocks.js";
import { Preview } from "./markdown.js";
import { draftsEnded } from "./page-drafts.js";
import { pageReader } from "./read.js";

export function markBlocks(body: string, text: string, prefix: string) {
  const { blocks } = parsePageBlocks(body);
  const token = prefix + "B";
  const lines = blocks.length ? text.split(/\r\n?|\n/) : [];
  const originals = blocks.map(({ line }, i) => {
    const original = lines[line]!;
    lines[line] = token + i + "Z";
    return original;
  });
  return { text: blocks.length ? lines.join("\n") : text, token, blocks, originals };
}

type Result = PageBlocks["blocks"][number];
type Snapshot = { result: Result; time: number };
type State = { saved?: Snapshot; failed?: boolean; unsupported?: boolean };
const empty = {
  tasks: "No recent tasks in this project.", roadmap: "Nothing on the Roadmap yet.",
  "pr-ci": "No pull request checks yet.", spend: "No spending recorded this month.", memory: "No active decisions yet.",
};
const localTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function Rows({ source, state, pending, refresh }: {
  source: Result["source"]; state: State; pending: boolean; refresh: () => void;
}) {
  const tasks = source === "tasks";
  const { saved, failed } = state;
  if (saved?.result.restricted) return <p>Only operators can see spending.</p>;
  if (!saved && !failed) return <span className="k-sr" role="status" aria-label="Loading" />;
  if (!saved) return <div className="cv-refresh">
    <span role="status">{tasks ? "These tasks can't be shown right now." : source === "roadmap" ? "The Roadmap can't be shown right now." : "Couldn’t load this list."}</span>
    <button type="button" disabled={pending} onClick={refresh}>Try again</button>
  </div>;
  const time = localTime.format(saved.time);
  const { rows, truncated } = saved.result;
  return <>
    {!rows.length && <div>{empty[source]}</div>}
    {rows.map(({ id, title, status }, i) => {
      const label = <><bdi>{title}</bdi> <bdi>{status}</bdi></>;
      return tasks ? <a className="cv-row" key={id + i} href={"/t/" + encodeURIComponent(id)}>{label}</a>
        : <div className="cv-row" key={id + i}>{label}</div>;
    })}
    {truncated && <div className="cv-limit">Showing the {rows.length} most recent</div>}
    <div className="cv-refresh">
      <span role="status">{failed ? "Couldn't refresh. Showing " + time + "." : "Updated " + time}</span>
      <button type="button" aria-label="Refresh" title="Refresh" disabled={pending} onClick={refresh}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M20 10a8 8 0 1 0 0 5M20 4v6h-6" />
        </svg>
      </button>
    </div>
  </>;
}

export function BlockPreview({ detail, option, marked, text, active, unavailable }: {
  detail: PageRead; option: string; marked: ReturnType<typeof markBlocks>; text: string; active: boolean; unavailable: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const { blocks, token, originals } = marked;
  // The workspace restores scroll before async rows arrive. Reserve their last
  // measured heights on Back without keeping any task data in browser history.
  const [place] = useState(() => {
    if (typeof window === "undefined") return null;
    const p = window.history.state?.canvasReturn;
    return p?.project === detail.project.id && p.slug === detail.page.slug && p.digest === detail.page.digest &&
      p.option === option ? p as { top: number; heights: number[] } : null;
  });
  function remember() {
    const node = root.current!;
    const heights: number[] = [];
    for (const block of node.querySelectorAll<HTMLElement>("[data-block]")) heights[Number(block.dataset.block)] = block.offsetHeight;
    const origin = node.closest<HTMLElement>("[data-reply-origin]");
    const canvasReturn = { project: detail.project.id, slug: detail.page.slug, digest: detail.page.digest, option,
      reply: origin?.dataset.replyOrigin, chatTop: origin?.closest("[data-workspace-chat]")?.querySelector(".lc-scroll-body")?.scrollTop,
      attached: !node.closest("[data-library]"), top: node.closest(".cv-body")?.scrollTop, heights };
    window.history.replaceState({ ...window.history.state, canvasReturn }, "");
  }
  useLayoutEffect(() => {
    if (!place || !blocks.length) return;
    const scroll = root.current?.closest(".cv-body");
    if (!scroll) return;
    const frame = requestAnimationFrame(() => { scroll.scrollTop = place.top; });
    return () => cancelAnimationFrame(frame);
  }, [place]);
  const [states, show] = useState<State[]>([]);
  const [pending, setPending] = useState(false);
  const supported = useRef<boolean | undefined>(undefined);
  const refresh = useRef(() => {});
  useLayoutEffect(() => {
    if (!blocks.length) return;
    if (!active) {
      window.addEventListener(draftsEnded, unavailable);
      return () => window.removeEventListener(draftsEnded, unavailable);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const dashboard = blocks.some(b => b.source !== "tasks" && b.source !== "roadmap");
    const visible = new Set<number>();
    const read = pageReader<PageBlocks | PageBlockCapabilities>(detail, "blocks", signal, unavailable);
    const values = states.slice();
    setPending(false);
    let busy = false;
    async function load(reason: "new" | "foreground" | "refresh") {
      if (busy || signal.aborted || document.hidden || supported.current === false) return;
      const indexes = [...visible].sort((a, b) => a - b).filter(i => {
        const state = values[i];
        return !state?.unsupported && (reason === "refresh" || !state ||
          (reason === "foreground" && (!state.saved || Date.now() - state.saved.time > 60_000)));
      });
      if (!indexes.length) return;
      busy = true;
      setPending(true);
      const failedRead = (i: number) => blocks[i]!.source === "spend" ? { failed: true } : { ...values[i], failed: true };
      try {
        if (supported.current === undefined) {
          const probe = await read("capabilities");
          signal.throwIfAborted();
          supported.current = "state" in probe && probe.state === "supported" && probe.sources?.join() === "tasks,roadmap" &&
            (!dashboard || probe.dashboard === true);
          if (!supported.current) throw Error("unsupported");
        }
        const list = indexes.filter(i => visible.has(i)).join(",");
        if (!list || document.hidden) return;
        const selection = dashboard ? "dashboard:" + list : list;
        const reply = await read(selection);
        signal.throwIfAborted();
        if (!("requested" in reply)) throw Error();
        const result = checkedBlocks(reply, { project: detail.project.id, slug: detail.page.slug,
          digest: detail.page.digest, blocks: selection }, blocks);
        const time = Date.parse(result.readAt);
        for (const block of result.blocks) {
          const i = block.index;
          values[i] = block.state === "ok" && (block.rows.length || !block.truncated)
            ? { saved: { result: block, time } } : failedRead(i);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof Error && error.message === "unsupported") supported.current = false;
        for (const i of indexes) values[i] = failedRead(i);
      } finally {
        busy = false;
        if (!signal.aborted) {
          setPending(false);
          show(supported.current === false ? blocks.map(() => ({ unsupported: true })) : values.slice());
          void load("new");
        }
      }
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const i = Number((entry.target as HTMLElement).dataset.block);
        if (entry.isIntersecting) visible.add(i);
        else visible.delete(i);
      }
      void load("new");
    });
    root.current!.querySelectorAll("[data-block]").forEach(node => observer.observe(node));
    refresh.current = () => void load("refresh");
    const resume = () => { if (!document.hidden) void load("foreground"); };
    const end = () => { controller.abort(); unavailable(); };
    document.addEventListener("visibilitychange", resume);
    window.addEventListener(draftsEnded, end);
    return () => {
      controller.abort();
      observer.disconnect();
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener(draftsEnded, end);
    };
  }, [active, marked, text]);
  if (!blocks.length) return <Preview text={text} project={detail.project.id} />;
  return <div ref={root} onClick={event => {
    if (event.target instanceof Element && event.target.closest("a.cv-row") && !event.metaKey && !event.ctrlKey && !event.shiftKey) remember();
  }}>{text.split(new RegExp(token + "([0-5])Z")).map((part, n) => {
    if (!(n % 2)) return part.trim() ? <Preview key={n} text={part} project={detail.project.id} /> : null;
    const i = Number(part);
    const state = states[i] ?? {};
    return <div key={n} className="cv-block" data-block={i}
      style={{ minHeight: !state.saved && !state.failed && !state.unsupported
        ? place?.heights?.[i] ?? (blocks[i]!.source === "tasks" ? (blocks[i]!.limit + 1) * 44 : 132) : undefined }}>
      <p hidden={!state.unsupported}>{originals[i]}</p>
      {!state.unsupported && <Rows source={blocks[i]!.source} state={state} pending={pending} refresh={() => refresh.current()} />}
    </div>;
  })}</div>;
}
