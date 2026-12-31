import { ReplyLabel } from "./reply-label.js";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { LeadPageRef } from "../contracts/engine-api.js";
import type { PageList } from "../contracts/canvas-page.js";
import type { replyPages } from "../lead-pages.js";
import { loadCanvas } from "./canvas/attached.js";
import { draftsEnded, pageRequest } from "./canvas/page-drafts.js";
import type { ThreadItem } from "./thread-view.js";

type Card = ReturnType<typeof replyPages>[number];
type Batch = Pick<Awaited<ReturnType<typeof loadCanvas>>, "Cards" | "canLeavePage" | "UndoPage"> &
  { requested: Set<number>; cards: Card[]; canEdit: boolean };
type Selection = { id: number; trigger: HTMLElement; resume?: boolean };
const Pages = createContext<{ batch?: Batch | undefined; writable: boolean; failed: boolean; refresh: () => void; open: (selection: Selection) => void } | null>(null);

/** Only opaque slots are part of the thread. Hydrate a window together, after paint. */
export function ReplyPageBatch({ items, offline, edit, children }: {
  items: ThreadItem[]; offline: boolean; edit: (value: string) => void; children: ReactNode;
}) {
  const refs = items.flatMap(item => item.kind === "message" ? item.pageRefs ?? [] : []);
  const key = JSON.stringify(refs);
  const [batch, set] = useState<Batch>();
  const [selected, select] = useState<Selection>();
  const [failed, fail] = useState(false);
  const [tick, bump] = useState(0);
  const refresh = () => bump(n => n + 1);
  useEffect(() => {
    if (!refs.length) { set(undefined); return; }
    let alive = true;
    const clear = () => { alive = false; set(undefined); select(undefined); };
    window.addEventListener(draftsEnded, clear);
    if (offline) return () => window.removeEventListener(draftsEnded, clear);
    const returning = Number(history.state?.canvasReturn?.reply);
    const seen = new Set<number>();
    const visible = new Set<number>();
    let observer: IntersectionObserver | undefined;
    let request: AbortController | undefined;
    const read = async () => {
      const wanted = refs.filter(ref => !seen.has(ref.id) && (!observer || visible.has(ref.id) || ref.id === selected?.id || ref.id === returning));
      if (!wanted.length || request) return;
      const ids = wanted.slice(-48).map(ref => ref.id);
      request = new AbortController();
      try {
        const response = await pageRequest("/engine/canvas/pages?replies=" + ids.join(","), { cache: "no-store", signal: request.signal });
        if (!response.ok) {
          if (alive && response.status < 500) set(undefined);
          throw Error();
        }
        const result: { cards: Card[]; canEdit: boolean } = await response.json();
        if (!alive) return;
        const { Cards, canLeavePage, UndoPage } = await loadCanvas();
        if (!alive) return;
        const previous = seen.size > 0;
        for (const id of ids) seen.add(id);
        set(old => ({ requested: new Set(seen), cards: [...(previous ? old?.cards ?? [] : []), ...result.cards], canEdit: result.canEdit, Cards, canLeavePage, UndoPage }));
        fail(false);
      } catch { if (alive) fail(true); return; }
      finally { request = undefined; }
      if (alive && observer) void read();
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (!alive) return;
        if (refs.length <= 48) { void read(); return; }
        // Older windows need no file reads until their slots approach the viewport.
        observer = new IntersectionObserver(entries => {
          for (const entry of entries) {
            const id = Number(entry.target.getAttribute("data-page-slot"));
            if (entry.isIntersecting) visible.add(id);
            else visible.delete(id);
          }
          if (alive) void read();
        }, { rootMargin: "400px" });
        document.querySelectorAll("[data-page-slot]").forEach(slot => observer!.observe(slot));
      });
    });
    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    window.addEventListener(draftsEnded, clear);
    return () => {
      alive = false;
      request?.abort();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      window.removeEventListener(draftsEnded, clear);
    };
  }, [key, offline, tick]);
  // A live task link saved the exact reply, including which occurrence of the Page to return to.
  useEffect(() => {
    if (selected || !batch) return;
    const saved = history.state?.canvasReturn;
    if (!saved?.attached || !saved.reply) return;
    const card = batch.cards.find(c => String(c.id) === saved.reply);
    if (!card?.title || card.project !== saved.project || card.slug !== saved.slug || card.digest !== saved.digest) return;
    const trigger = document.querySelector<HTMLElement>(`[data-page-ref="${card.id}"]`);
    if (trigger) select({ id: card.id, trigger, resume: true });
  }, [batch, selected]);

  const writable = !!batch?.canEdit && !offline && !failed;
  const page = selected && refs.some(ref => ref.id === selected.id) && batch?.cards.find(card => card.id === selected.id);
  const open = (selection: Selection) => {
    const pane = selection.trigger.closest("[data-workspace-chat]")?.querySelector<HTMLElement>("[data-canvas-pane]");
    if (!pane) { select(selection); return; }
    if (selected?.id === selection.id) { pane.querySelector("button")?.focus(); return; }
    if (!batch?.canLeavePage(pane)) return;
    // Reuse the pane's Back entry. A nested History or Evidence view owns one more entry.
    const replace = () => {
      if (!selection.trigger.isConnected) return;
      history.replaceState({ ...history.state, canvasReturn: undefined }, "");
      select({ ...selection, resume: true });
    };
    if (pane.querySelector(".cv-back")) {
      window.addEventListener("popstate", replace, { once: true });
      history.back();
    } else replace();
  };
  // Keep the reader mounted when the saved answer replaces the live trigger.
  const reader = () => {
    if (!selected || !batch || !page || !page.title) return null;
    const { Cards } = batch;
    const { title, slug, project, digest, at, options, chosenOption, genre, status } = page;
    const list: PageList = { ok: true, project: { id: project, name: "" }, repo: "", canEdit: writable, total: 1, invalid: [],
      pages: [{ slug, title, digest, updatedAt: at, genre, status, chosenOption, path: "", preview: "", threadIds: [], taskIds: [],
        options: options.map(o => ({ ...o, preview: o.preview ?? "" })) }] };
    return <Cards key={page.id} list={list} place={{ kind: "chat", id: String(page.id), competing: false, edit,
      onOpen() {}, refresh: () => { select(undefined); refresh(); }, reply: selected.trigger, resume: !!selected.resume }} />;
  };
  return <Pages.Provider value={{ batch, writable: writable && !selected, failed, refresh, open }}>{children}{reader()}</Pages.Provider>;
}

export function ReplyPages({ refs }: { refs: LeadPageRef[] }) {
  const data = useContext(Pages);
  const [all, show] = useState(false);
  useEffect(() => {
    const returning = Number(history.state?.canvasReturn?.reply);
    if (refs.slice(3).some(ref => ref.id === returning)) show(true);
  }, [refs]);
  const batch = data?.batch;
  if (!data) return null;
  return <>
    {refs.slice(0, all ? refs.length : 3).map(ref => {
      const page = batch?.cards.find(card => card.id === ref.id);
      const minHeight = !(page?.latest ?? ref.latest) ? 44 : ref.options ? 96 : 72;
      const action = batch && page?.title && (page.undone || (page.undo && batch.canEdit));
      return <div className={action ? "lc-page-actions" : undefined} key={ref.id} data-page-slot={ref.id} style={{ marginBlock: 8 }}>
        {!batch || !page || !page.title ? <div style={{ minHeight }} className="lc-page-slot">
        {page?.deleted ? "This page was deleted." : data.failed || page ? <button onClick={data.refresh}>Retry page</button>
          : batch?.requested.has(ref.id) ? "Page unavailable" : null}
      </div> : <ReplyLabel data-canvas-card={page.slug} data-page-ref={ref.id}
        data-latest={page.latest} style={{ minHeight }}
        onClick={event => data.open({ id: ref.id, trigger: event.currentTarget })}>
        <strong>{page.title}</strong>
        {page.latest && <>
          <small>{page.action} · {page.actor} · {new Date(page.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</small>
          {!!page.options.length && <span>{page.options.map(o => <span key={o.key} aria-current={page.chosenOption === o.key}>
            {o.key} {o.title}{o.recommended && " · Recommended"}{page.chosenOption === o.key && " ✓"}</span>)}</span>}
        </>}
      </ReplyLabel>}
      {action && batch && page?.title && <batch.UndoPage key={page.undo ?? "done"} card={page} disabled={!data.writable} refresh={data.refresh} />}
      </div>;
    })}
    {!all && refs.length > 3 && <button className="lc-page-more" onClick={() => { show(true); if (!batch?.requested.has(refs[3]!.id)) data.refresh(); }}>{refs.length - 3} more</button>}
  </>;
}
