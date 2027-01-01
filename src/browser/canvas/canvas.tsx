import { lazy, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { applyLine, pageParts, plainPreview } from "../../contracts/canvas-page.js";
import type { PageOption, PageReturn, PageSummary as Summary, PageList as Listing, PageRead as Detail } from "../../contracts/canvas-page.js";
import { createLazyStyleLoader } from "../lazy-style.js";
import { keyed } from "../mutation-key.js";
import { loadDocument, pushPane } from "../navigate.js";
import { FormToken, LocalStepUpContext } from "../ui/index.js";
import { KButton, KIcon, KLinkButton, KOverlay, KSeg, KSelect } from "../ui/kit/index.js";
import { threadWhen } from "../views/when.js";
import { Changes, section } from "./changes.js";
import { pageLink, Preview } from "./markdown.js";
import { move, usePane } from "./pane.js";
import { draftKey, draftsEnded, pageRequest } from "./page-drafts.js";
import { api, read, recover, savedText, Writing } from "./writing.js";
import { snapshot } from "./snapshot.js";
export { NewPage } from "./writing.js";

declare const __SO_CANVAS_CSS__: string | undefined;
export const ensureStyles = createLazyStyleLoader(() => typeof __SO_CANVAS_CSS__ === "string" ? __SO_CANVAS_CSS__ : "", 3000);

type Access = Pick<Detail, "project" | "canEdit" | "signIn">;
export type Place = {
  id:string;
  kind:"thread" | "task" | "chat";
  reply?: HTMLElement;
  resume?: boolean;
  refresh?: () => void;
  competing:boolean;
  readOnly?:boolean;
  onOpen: () => void;
  edit?: (text:string) => void;
  attach?: (file:File) => void;
  activity?: () => void;
};

const Screens = lazy(() => import("./screens.js").catch(() => ({ default: () =>
  <p role="alert">Couldn’t load screens. Reload the page to try again.</p> })));
const Present = lazy(() => import("./present.js").catch(() => ({ default: ({ done }: { done: () => void }) =>
  <div role="alert">Couldn’t load the slides. Reload to try again. <KButton label="Dismiss" onClick={done} /></div> })));
const Evidence = lazy(() => import("./evidence.js").catch(() => ({ default: () =>
  <p role="alert">This item is unavailable.</p> })));
const CitedPreview = lazy(() => import("./evidence.js").then(module => ({ default: module.CitedPreview }))
  .catch(() => ({ default: ({detail,option}: {detail: Detail; option: string}) =>
    <Preview text={section(detail.page.body,option)} project={detail.project.id} /> })));

const History = lazy(() => import("./history.js").catch(() => ({ default: () =>
  <div role="alert" className="cv-body">Couldn’t load history. Reload the page to try again.</div> })));

const changed = "This page changed. Check it and apply again.";
const applied = "Applied. Send the message when you’re ready.";
const handoff = "toolroll.canvas.selection";

function Options({options, current, select}: {options:PageOption[]; current:string; select:(key:string) => void}) {
  if (options.length < 2) return null;
  if (options.length > 5) return <KSelect aria-label="Option" value={current} onChange={e => select(e.target.value)}
    items={options.map(({key,title}) => [key, [key,title].filter(Boolean).join(" · ")] as const)} />;
  return <KSeg label="Option" items={options.map(({key,title}) => ({key,label:key,title}))} current={current} onChange={select} />;
}

function messageBox(place: Place) {
  return document.querySelector<HTMLTextAreaElement>(place.kind === "chat" ? "[data-workspace-composer] textarea" : place.kind === "thread" ? "#direct-chat-reply" :
    "#task-activity :is(#task-message, [data-steer-note] textarea)");
}

function prepare(place: Place, line: string) {
  const box = messageBox(place);
  if (!box || box.disabled || box.readOnly) return "This conversation can’t take messages right now.";
  const extra = (box.value && !box.value.endsWith("\n") ? "\n" : "") + line;
  const next = box.value + extra;
  if (box.maxLength > 0 && next.length > box.maxLength) return "Shorten your draft to make room for this line.";
  return { box, extra, next };
}

function append(place: Place, line: string) {
  const draft = prepare(place, line);
  if (typeof draft === "string") return draft;
  const { box, extra, next } = draft;
  const edit = place.edit;
  if (edit) {
    flushSync(() => edit(next));
    box.focus();
  } else {
    flushSync(() => place.activity?.());
    box.focus();
    if (document.activeElement !== box) return "Couldn’t focus the message box.";
    box.setSelectionRange(box.value.length, box.value.length);
    // Both task composers persist native edits in their own React onChange handlers.
    if (!document.execCommand?.("insertText", false, extra) && box.value !== next) return "Copy this line into your message.";
  }
  if (box.value !== next) return "Couldn’t add the line to your draft.";
  box.setSelectionRange(next.length, next.length);
  return applied;
}

function summaryOf({page,options}: Detail): Summary {
  const meta = page.frontmatter;
  const parts = pageParts(page.body);
  return {
    slug:page.slug, path:page.path, digest:page.digest, title:meta.title, genre:meta.genre, status:meta.status, updatedAt:meta.updated_at,
    threadIds:meta.thread_ids, taskIds:meta.task_ids, chosenOption:meta.chosen_option, preview:plainPreview(page.body,280),
    options: options.map(option => ({ ...option, preview: plainPreview(parts.options.find(o => o.key === option.key)?.body ?? "", 280) })),
  };
}

type Open = {slug:string; host:HTMLElement; trigger:HTMLElement};
type Context = {place:Place; open:Open | null; show:(slug:string, trigger:HTMLElement) => void; close:(after?:() => void) => void};

export function canLeavePage(host: Element) {
  if (host.querySelector("[data-draft-unsaved]")) {
    host.querySelector<HTMLElement>("[data-draft-unsaved] .cv-note")?.scrollIntoView({ block: "nearest" });
    return false;
  }
  return !host.querySelector("[data-page-dirty]") || confirm("Leave this page and keep your draft?");
}

export function Cards({list, place}: {list:Listing; place:Place}) {
  const [open,setOpen] = useState<Open | null>(null);
  const entry = useRef<ReturnType<typeof pushPane>>(null);
  const then = useRef<(() => void) | undefined>(undefined);
  const [receipt, setReceipt] = useState("");
  const active = useRef<HTMLElement | null>(null);
  const current = useRef(place);
  current.current = place;
  useEffect(() => {
    if (!list.canEdit || place.readOnly) return;
    let pending: { kind: string; id: string; slug: string; project: string; key: string; digest: string } | null;
    try {
      pending = JSON.parse(sessionStorage.getItem(handoff) ?? "null");
      if (pending?.kind !== place.kind || pending.id !== place.id || pending.project !== list.project.id) return;
      sessionStorage.removeItem(handoff);
    } catch { return; }
    if (!/^[a-z0-9-]{1,80}$/.test(pending.slug)) return;
    let left = false;
    void read(pending.slug, list.project.id).then(data => {
      if (left) return;
      const chosen = data.options.find(o => o.key === pending.key);
      if (!data.canEdit || data.page.digest !== pending.digest || (pending.key && (!chosen || data.page.frontmatter.chosen_option !== pending.key)) ||
          !data.returns.some(r => r.visible && r.kind === place.kind && r.id === place.id)) {
        setReceipt(changed);
        return;
      }
      const line = applyLine(data.page, chosen);
      const message = append(current.current, line);
      setReceipt(message === applied ? message : message + " " + line);
    }).catch(() => { if (!left) setReceipt("Couldn’t open this page. Try again."); });
    return () => { left = true; };
  }, [place.kind, place.id, list.project.id, list.canEdit]);

  const close = (after?:() => void) => {
    if (!entry.current) { after?.(); return; }
    then.current ??= after;
    entry.current.close();
  };
  useLayoutEffect(() => () => entry.current?.stop(), []);
  useEffect(() => { if (open && place.competing) close(); }, [place.competing,open]);

  function show(slug:string, trigger:HTMLElement, resume = false) {
    const host = trigger.closest<HTMLElement>("[data-direct-chat-page],[data-task-page],[data-workspace-chat]");
    const card = trigger.closest<HTMLElement>("[data-canvas-card]");
    if (!host || !card) return;
    if (entry.current && !canLeavePage(host)) return;
    active.current = trigger;
    if (entry.current) { setOpen({slug,host,trigger}); return; }
    const scroll = host.querySelector("[data-direct-chat-scroll-body],.lc-scroll-body") ?? host.closest(".so-page-content") ?? host;
    const saved = resume && place.reply ? history.state?.canvasReturn : null;
    const top = saved?.reply === place.id && Number.isFinite(saved.chatTop) ? saved.chatTop : scroll.scrollTop;
    const back = () => {
      if (!canLeavePage(host)) {
        then.current = undefined;
        entry.current = pushPane(back);
        return;
      }
      entry.current = null;
      const origin = place.reply ? host.querySelector<HTMLElement>('[data-page-ref="' + place.id + '"]') ?? trigger : active.current ?? trigger;
      move(origin.closest<HTMLElement>("[data-canvas-card]") ?? card,false,() => {
        setOpen(null);
        queueMicrotask(() => {
          if (!host.isConnected) return;
          scroll.scrollTop = top;
          current.current.refresh?.();
          origin.focus({preventScroll:true});
          const next = then.current;
          then.current = undefined;
          next?.();
        });
      });
    };
    const item = pushPane(back, resume);
    if (!item) return;
    entry.current = item;
    if (resume) { current.current.onOpen(); setOpen({slug,host,trigger}); return; }
    move(card,true,() => {
      if (entry.current !== item) return;
      current.current.onOpen();
      setOpen({slug,host,trigger});
    });
  }

  useEffect(() => {
    const trigger = place.reply, page = list.pages[0];
    if (!trigger || !page) return;
    let alive = true;
    queueMicrotask(() => { if (alive && !entry.current) show(page.slug, trigger, place.resume); });
    return () => { alive = false; };
  }, [place.reply]);

  // Back from a live task lands on the pane's existing history entry.
  useLayoutEffect(() => {
    function resume() {
      const place = history.state?.canvasReturn;
      if (entry.current || place?.reply || !place?.attached || place.project !== list.project.id) return;
      const page = list.pages.slice(0,3).find(p => p.slug === place.slug && p.digest === place.digest);
      const trigger = page && document.querySelector<HTMLElement>(`[data-canvas-card="${CSS.escape(page.slug)}"] .cv-open`);
      if (page && trigger) show(page.slug, trigger, true);
    }
    resume();
    window.addEventListener("popstate", resume);
    return () => window.removeEventListener("popstate", resume);
  }, [list]);
  const context = {place,open,show,close};
  const cards = list.pages.slice(0,3);
  useEffect(() => {
    if (open && !list.pages.slice(0,3).some(page => page.slug === open.slug)) close();
  }, [list,open]);
  if (!cards.length && !receipt) return null;
  if (place.reply && cards[0]) return <Page source={list} summary={cards[0]} context={context} />;
  return <div className="cv-cards">
    {receipt && <div className="cv-status" role="status">{receipt}</div>}
    {cards.map(summary => <Page key={list.project.id + summary.slug} source={list} summary={summary} context={context} />)}
    {list.total > 3 && <a className="k-link" href={"/library?" + new URLSearchParams({kind:"page",project:list.project.id})}>{list.total-3} more in Library</a>}
  </div>;
}

export function LibraryPage({detail,back}: {detail:Detail & {option?:string}; back:string}) {
  const summary = useMemo(() => summaryOf(detail), [detail]);
  return <Page source={detail} summary={summary} initial={detail} back={back} />;
}

function Page({source,summary,initial,context,back}: {
  source:Access; summary:Summary; initial?:Detail & {option?:string}; context?:Context; back?:string;
}) {
  const {slug} = summary;
  const project = source.project.id;
  const csrf = useContext(FormToken);
  const noPassword = useContext(LocalStepUpContext);
  const [detail,setDetail] = useState(() => {
    try {
      if (initial?.draftScope && sessionStorage.getItem("toolroll.createdPage") === initial.draftScope + project + initial.page.digest) {
        return {...initial,base:{state:"edit" as const,body:""}};
      }
    } catch { /* No session storage. */ }
    return initial;
  });
  const [error,setError] = useState("");
  const [status,say] = useState("");
  const [busy,setBusy] = useState(false);
  const [selected,select] = useState(() => {
    const place = typeof window !== "undefined" && window.history.state?.canvasReturn;
    if (place && place.project === project && place.slug === slug && place.digest === summary.digest) return String(place.option);
    return initial?.option || (initial && new URLSearchParams(location.search).get("option")) || "";
  });
  const [changes,setChanges] = useState(false);
  const [retry,reload] = useState(0);
  const open = context?.open?.slug === slug ? context.open : null;
  const visible = !!initial || !!open;
  const place = context?.place;
  const latest = useRef(context);
  latest.current = context;
  const mounted = useRef(false);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const card = useMemo(() => detail ? summaryOf(detail) : summary, [detail,summary]);
  const option = card.options.find(o => o.key === (selected || card.chosenOption)) ?? card.options[0] ?? null;
  const key = option?.key ?? "";
  const unlock = place?.readOnly ? undefined : noPassword !== undefined ? {label:"Set a password to apply",href:noPassword} :
    (detail ?? source).signIn ? {label:"Sign in to apply",href:"/login?return=" + encodeURIComponent(pageLink(project,slug,key))} : undefined;
  const canEdit = !place?.readOnly && !unlock && source.canEdit && (detail?.canEdit ?? true);
  const saved = card.chosenOption;
  const text = useMemo(() => detail ? section(detail.page.body,key) : "", [detail,key]);
  const choose = (value:string) => { if (!busy) { select(value); say(""); setFallback(""); } };
  const [fallback,setFallback] = useState("");
  const deliver = (line:string) => {
    const put = () => {
      if (!mounted.current || !latest.current) return;
      const message = append(latest.current.place,line);
      say(message);
      setFallback(message === applied ? "" : line);
    };
    if (latest.current?.open?.slug === slug) latest.current.close(put);
    else put();
  };

  useEffect(() => {
    if (!visible && !busy) { setDetail(undefined); setError(""); say(""); }
  }, [summary]);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setError("");
    void read(slug,project).then(data => {
      if (!cancelled) setDetail(data);
    }, code => {
      if (!cancelled) setError(code?.cause === 404 ? "This page was moved or deleted." : "Couldn’t read this page.");
    });
    return () => { cancelled = true; };
  }, [open,slug,project,retry]);
  useEffect(() => {
    if (!visible || !changes || !detail || detail.base || busy) return;
    let cancelled = false;
    void read(slug,project,true).then(data => {
      if (cancelled) return;
      if (detail.page.digest !== data.page.digest) say(changed);
      setDetail(data);
    }, () => { if (!cancelled) setDetail({...detail,base:{state:"unreadable"}}); });
    return () => { cancelled = true; };
  }, [visible,changes,detail,slug,project,busy]);

  async function apply(target?:PageReturn) {
    if (!canEdit || busy) return;
    if (place) {
      const draft = prepare(place, applyLine(card, option));
      if (typeof draft === "string") { say(draft); return; }
    }
    setBusy(true);
    say("");
    try {
      let data = detail && option ? detail : await read(slug,project);
      if (!mounted.current) return;
      if (!data.canEdit) { setDetail(data); say("You can no longer apply this page."); return; }
      const latest = data.options.find(o => o.key === key) ?? null;
      // Only the exact version on screen is applied.
      if (data.page.digest !== card.digest || (place && place.kind !== "chat" && !data.returns.some(r => r.visible && r.kind === place.kind && r.id === place.id))) {
        setDetail(data);
        say(changed);
        return;
      }
      if (latest && data.page.frontmatter.chosen_option !== key) {
        const response = await pageRequest(api + "/" + encodeURIComponent(slug), {
          method:"POST", headers:keyed({"content-type":"application/json","x-csrf-token":csrf}),
          body:JSON.stringify({project,chosenOption:key,status:"decided",expectedDigest:data.page.digest,rationale:"Chose option " + key + " in Canvas."}),
        });
        const result = await response.json();
        if (response.status === 409 && result.error === "stale") {
          setDetail(await read(slug,project,changes));
          say(changed);
          return;
        }
        if (!response.ok && result.error === "decision") { say(result.message); return; }
        if (!response.ok || !result.ok) throw new Error();
        data = {...data,...result};
        setDetail(data);
      }
      if (!mounted.current) return;
      const line = applyLine(data.page,latest);
      if (place) deliver(line);
      else if (target) {
        const destination = data.returns.find(r => r.visible && r.kind === target.kind && r.id === target.id);
        if (!destination) { say("This conversation is no longer available."); return; }
        try {
          sessionStorage.setItem(handoff,JSON.stringify({kind:target.kind,id:target.id,project,slug,key,digest:data.page.digest}));
          loadDocument(destination.href);
        } catch { setFallback(line); say("Copy this line into your message."); }
      }
    } catch { say("Couldn’t apply this page. Open it again to check the latest version."); }
    finally { setBusy(false); }
  }

  const controls = <Options options={card.options} current={key} select={choose} />;
  const notice = <div role="status" className="cv-status">{status === applied && saved ? "Send the message when you’re ready." : status}{fallback && <p>{fallback}</p>}</div>;
  const check = saved && <span className="cv-applied"><KIcon name="check" small /> Chose {saved}</span>;
  const reader = visible && <Reader unavailable={() => {
    setDetail(undefined);
    setError("This page changed or is no longer available.");
  }} onSave={(data,before) => {
    setDetail({...data,base:{state:"edit",body:before}});
    setChanges(false);
    say("");
  }} {...{open,detail,card,text,changes,setChanges,controls,canEdit,busy,apply,notice,check,error}}
    unlock={unlock} option={key} back={back ?? "/library"} close={() => context?.close()} retry={() => initial ? location.reload() : reload(n => n+1)}
    attach={!place?.readOnly && place?.attach ? file => context?.close(() => latest.current?.place.attach?.(file)) : undefined}
    kind={place?.kind} />;
  if (!context) return reader;
  if (context.place.reply) return open ? createPortal(reader, open.host) : null;
  return <>
    <article className="cv-card" data-canvas-card={slug}>
      <div><strong>{card.title}</strong>
        <div className="cv-meta">{card.genre === "ab-decision" ? "Decision" : "Page"} {threadWhen(card.updatedAt)}
          {card.status === "archived" && " Archived"} {check}</div>
      </div>
      {controls}
      <div>{option?.title && <strong>{option.title}</strong>}
        <div className="cv-excerpt">{option ? option.preview : card.preview}</div></div>
      <div className="cv-actions">
        <KButton className="cv-open" label="Open in Canvas" aria-expanded={!!open} onClick={e => {
          if (open) { open.host.querySelector<HTMLElement>("[data-canvas-pane] button")?.focus(); return; }
          setChanges(false);
          setDetail(undefined);
          setError("");
          say("");
          setFallback("");
          context.show(slug,e.currentTarget);
        }} />
        {option && canEdit && key !== saved && !open && <KButton variant="ghost" disabled={busy}
          label={`Apply ${key} to ${context.place.kind}`} onClick={() => void apply()} />}
      </div>
      {!open && notice}
    </article>
    {open && createPortal(reader,open.host)}
  </>;
}

function Reader({unavailable,onSave,open,detail,card,text,option,unlock,controls,changes,setChanges,apply,canEdit,busy,close,notice,check,back,kind,attach,error,retry}: {
  unavailable:() => void; onSave:(data:Detail,before:string) => void;
  open:Open | null; detail:Detail | undefined; card:Summary; text:string; option:string; controls:React.ReactNode;
  changes:boolean; setChanges:(changes:boolean) => void; apply:(target?:PageReturn) => Promise<void>;
  canEdit:boolean; busy:boolean; close:() => void; notice:React.ReactNode; check:React.ReactNode;
  unlock:{label:string; href:string} | undefined; back:string; kind:Place["kind"] | undefined; attach:((file:File) => void) | undefined; error:string; retry:() => void;
}) {
  const owner = canEdit && detail?.draftScope;
  const [writing,write] = useState<"new" | "edit" | null>(null);
  const [history, showHistory] = useState<boolean | { index: number; trigger: HTMLElement; detail: Detail }>(false);
  const personal = detail?.repo === "personal";
  const citation = typeof history === "object" ? history : null;
  const entry = useRef<ReturnType<typeof pushPane>>(null);
  const backToPage = () => {
    showHistory(false);
    requestAnimationFrame(() => (citation?.trigger ?? panel.current?.querySelector<HTMLButtonElement>(".cv-more"))?.focus({preventScroll:true}));
  };
  const leave = () => entry.current ? entry.current.close() : backToPage();
  const {panel,focus,setFocus,phone,bar} = usePane(open?.trigger ?? null,close,history ? leave : undefined);
  useLayoutEffect(() => {
    if (!history) return;
    panel.current?.querySelector<HTMLButtonElement>(".cv-back button")?.focus({preventScroll:true});
    entry.current = pushPane(backToPage);
    const end = () => { unavailable(); leave(); };
    window.addEventListener(draftsEnded,end);
    return () => { entry.current?.stop(); entry.current = null; window.removeEventListener(draftsEnded,end); };
  },[history]);
  const browsing = history && !!detail && !error;
  useLayoutEffect(() => {
    if (owner && detail && recover(draftKey(owner,detail.project.id,card.slug),card.slug)) write("edit");
  },[owner,card.slug,detail?.project.id]);
  const done = () => {
    write(null);
    requestAnimationFrame(() => panel.current?.querySelector<HTMLButtonElement>(".cv-edit")?.focus());
  };
  const [menu,setMenu] = useState<{trigger:HTMLElement; more:boolean} | null>(null);
  const [message,say] = useState("");
  const [presenting,present] = useState(false);
  const [painting,paint] = useState(false);
  const preview = useRef<HTMLDivElement>(null);
  const returns = detail?.returns.filter(r => r.visible) ?? [];
  const target = kind ?? (returns.length === 1 ? returns[0]!.kind : null);
  const label = target ? "Apply to " + target : returns.length ? "Apply" : "Choose " + option;
  useLayoutEffect(() => {
    const content = panel.current?.querySelector(".cv-body");
    if (content) content.scrollTop = 0;
    say("");
  }, [option,changes]);
  async function copy() {
    setMenu(null);
    if (!detail) return;
    const href = location.origin + pageLink(detail.project.id,card.slug,option);
    try { await navigator.clipboard.writeText(href); say("Link copied."); }
    catch { say("Copy this link " + href); }
  }
  const [copyView, mountCopy] = useState<React.ReactPortal | null>(null);
  async function saveCopy(pdf: boolean) {
    setMenu(null);
    if (!detail || painting) return;
    const tab = pdf ? window.open("", "_blank") : null;
    if (pdf && !tab) { say("Allow pop-ups to print this page or save a PDF."); return; }
    if (tab) tab.opener = null;
    paint(true);
    try {
      const { exportPage } = await import("./export.js");
      if (!panel.current) { tab?.close(); return; }
      exportPage(detail.page, tab, mountCopy);
      say("");
    } catch { tab?.close(); say("Couldn’t export this page. Try again."); }
    finally { paint(false); }
  }
  async function image(send:boolean) {
    setMenu(null);
    if (!preview.current || painting) return;
    paint(true);
    try {
      const blob = await snapshot(preview.current,card.title);
      if (!preview.current) return;
      const name = card.slug + (option ? "-" + option : "") + ".png";
      if (send) attach?.(new File([blob],name,{type:"image/png"}));
      else {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = name;
        link.click();
        requestAnimationFrame(() => URL.revokeObjectURL(link.href));
      }
    } catch { say("Couldn’t make the image. Try again."); }
    finally { paint(false); }
  }
  return <section ref={panel} className="cv-pane" data-canvas-pane={card.slug} data-reply-origin={open?.trigger.dataset.pageRef} data-focus={focus || undefined}
    data-library={!open || undefined} aria-label="Canvas" role={phone && open ? "dialog" : "region"}>
    {writing && owner && detail ? <Writing key={owner + detail.project.id + card.slug} owner={owner} project={detail.project.id}
      {...(writing === "edit" ? {original:detail} : {})} cancel={done} saved={(data,before) => { onSave(data,before); done(); }} /> : <>
    <div className="cv-surface" inert={browsing}>
    <header className="cv-top" {...bar}>
      {open ? <KButton variant="ghost" label={phone ? "Done" : "Close"} iconOnly="x" onClick={close} />
        : <KLinkButton variant="ghost" lead="back" label="Back to Library" href={back} />}
      {error ? <strong>{card.title}</strong> : personal && detail?.base?.state !== "edit" ? null :
        <KSeg label="View" current={changes ? "Changes" : "Preview"} items={["Preview","Changes"].map(key => ({key,label:key}))}
          onChange={key => setChanges(key === "Changes")} />}
      {open && !phone && <KButton variant="ghost" label={focus ? "Exit focus" : "Focus"} onClick={() => setFocus(!focus)} />}
      {owner && !error && <KButton className="cv-edit" variant="ghost" label="Edit" disabled={busy || (changes && !detail?.base)}
        onClick={() => { setChanges(false); write("edit"); }} />}
      {detail && !error && <KButton className="cv-more" variant="ghost" label="More" iconOnly="more" disabled={painting}
        onClick={e => setMenu({trigger:e.currentTarget,more:true})} />}
    </header>
    {error ? <div role="status" className="cv-body">{error} <KButton label="Try again" onClick={retry} /></div> : <>
      <div className="cv-info">
        {card.status === "archived" && <span>Archived</span>}
        {check}
        {notice}
        <span role="status">{message}</span>
      </div>
      <div className="cv-body" tabIndex={0}>
        {!detail ? <div className="cv-loading" role="status">Opening Canvas…</div> :
          <div className="cv-paper">
            <h1 className="cv-title">{card.title}</h1>
            {!changes && card.genre === "deck" && <>
              <KButton className="cv-present" label="Present" onClick={() => present(true)} />
              {presenting && <Suspense fallback={<p role="status">Opening slides…</p>}>
                <Present key={detail.page.digest} detail={detail} done={() => present(false)} />
              </Suspense>}
            </>}
            <div ref={preview} hidden={changes}>{!personal && detail.page.body.includes("[[") ?
              <Suspense fallback={<p role="status">Opening…</p>}>
                <CitedPreview key={detail.project.id + card.slug + detail.page.digest + option}
                  active={!changes && !browsing} unavailable={unavailable} detail={detail} option={option} open={(index, trigger) => showHistory({ index, trigger, detail })} />
              </Suspense> : <Preview text={text} project={detail.project.id} />}</div>
            {!personal && !changes && ["user-journey","design","spec"].includes(card.genre) &&
              <Suspense fallback={null}><Screens detail={detail} key={detail.page.digest} /></Suspense>}
            {changes && (detail.base?.state === "edit"
              ? <Changes current={savedText(detail.page)} option="" base={detail.base} />
              : <Changes current={text} option={option} base={detail.base} />)}
            {!open && returns.length > 0 && <nav className="cv-returns">{returns.map(r =>
              <a className="k-link" key={r.kind+r.id} href={r.href}>Open {r.kind}{r.title && " · " + r.title}</a>)}</nav>}
          </div>}
      </div>
      <div className="cv-controls">{controls}
        {!personal && canEdit && (target || returns.length || option) && <KButton className="cv-apply" variant="primary" label={label}
          disabled={busy || !detail || (changes && !detail.base) || (!!option && option === card.chosenOption)}
          onClick={e => !kind && returns.length > 1 ? setMenu({trigger:e.currentTarget,more:false}) : void apply(kind ? undefined : returns[0])} />}
        {unlock && option && <KLinkButton className="cv-apply" {...unlock} />}
      </div>
    </>}
    </div>
    {browsing && <div className="cv-surface cv-back">
      <header className="cv-top"><KButton variant="ghost" lead="back" label="Back to page" onClick={leave} /><strong>{citation ? "Evidence" : "History"}</strong></header>
      <Suspense fallback={<p role="status">Opening…</p>}>
        {citation ? citation.detail === detail ? <Evidence detail={detail} index={citation.index} unavailable={() => { unavailable(); leave(); }} />
          : <p role="status">This item is unavailable.</p> :
        <History render={Changes} key={detail.project.id + card.slug + detail.page.digest + owner} detail={detail}
          edit={owner && !busy ? () => { leave(); setChanges(false); write("edit"); } : undefined}
          unavailable={() => { unavailable(); leave(); }} />}
      </Suspense>
    </div>}
    {copyView}
    {menu && <KOverlay kind="menu" title={menu.more ? "More" : "Apply to"} trigger={menu.trigger} onClose={() => setMenu(null)}>
      {menu.more ? <>
        {!personal && <button type="button" disabled={busy} onClick={() => { setMenu(null); showHistory(true); }}>History</button>}
        {owner && <button type="button" disabled={busy} onClick={() => { setMenu(null); write("new"); }}>New page</button>}
        <button type="button" className="cv-copy" onClick={() => void copy()}>Copy link<small>{personal ? "Only you can open this page" : "Only people who can sign in"}</small></button>
        <button type="button" onClick={() => void saveCopy(false)}>Save HTML</button>
        <button type="button" onClick={() => void saveCopy(true)}>Print or save PDF</button>
        <button type="button" onClick={() => void image(false)}>Save image</button>
        {attach && <button type="button" onClick={() => void image(true)}>Send image to chat</button>}
      </> : returns.map(r => <button type="button" key={r.kind+r.id} onClick={() => { setMenu(null); void apply(r); }}>
        {r.kind === "thread" ? "Thread" : "Task"} · {r.title ?? r.id}</button>)}
    </KOverlay>}
    </>}
  </section>;
}

/** Loaded with the card, after chat paint. The opaque operation belongs to this reply. */
export function UndoPage({ card, disabled, refresh }: {
  card: { id: number; project: string; slug: string; undo?: string | undefined; undone?: boolean | undefined };
  disabled: boolean; refresh: () => void;
}) {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState("");
  if (card.undone || done) return <span className="lc-undo" role="status">Undone</span>;
  if (!card.undo) return null;
  const undo = async () => {
    setBusy(true);
    setError("");
    try {
      const response = await pageRequest(api + "/" + encodeURIComponent(card.slug), {
        method: "POST", headers: keyed({ "content-type": "application/json", "x-csrf-token": csrf }),
        body: JSON.stringify({ project: card.project, reply: String(card.id), undo: card.undo }),
      });
      const result = await response.json();
      if (response.ok && result.undone === true) setDone(true);
      else if (result.error === "stale") setError("This part of the page has changed since the Lead edited it.");
      else setError("Couldn’t undo this edit. Try again.");
    } catch { setError("Couldn’t undo this edit. Try again."); }
    finally { setBusy(false); refresh(); }
  };
  return <>
    <button type="button" className="lc-undo" disabled={disabled || busy} onClick={() => void undo()}>Undo</button>
    {error && <span role="alert">{error}</span>}
  </>;
}
