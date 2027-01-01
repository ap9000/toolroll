import { useContext, useLayoutEffect, useRef, useState } from "react";
import { pageFence, MAX_PAGE_BYTES, PAGE_TOO_LARGE, type PageRead, type PageRecord } from "../../contracts/canvas-page.js";
import { FormToken } from "../ui/index.js";
import { KButton } from "../ui/kit/index.js";
import { threadWhen } from "../views/when.js";
import { keyed } from "../mutation-key.js";
import { loadDocument } from "../navigate.js";
import { draftKey, draftsEnded, pageRequest, readPageDraft, storePageDraft } from "./page-drafts.js";
import { formatSelection, pastedTable } from "./compose.js";
import { Changes } from "./changes.js";
import { pageLink, Preview } from "./markdown.js";
import { canvasEscape } from "./pane.js";

export const api = "/engine/canvas/pages";

export async function read(slug: string, project: string, base = false): Promise<PageRead> {
  const query = new URLSearchParams({project});
  if (base) query.set("base","head");
  const response = await pageRequest(api + "/" + encodeURIComponent(slug) + "?" + query, {cache:"no-store"});
  if (!response.ok) throw new Error("Page unavailable", { cause: response.status });
  return response.json();
}
type Text = { title: string; body: string };
type Draft = Text & { slug: string; digest: string | null; mine?: Text; idempotencyKey?: string };
const documentText = ({title,body}:Text) => title + "\n" + body;
const fromPage = (p: PageRecord) => ({title:p.frontmatter.title, body:p.body});
export const savedText = (p: PageRecord) => documentText(fromPage(p));
const fits = (t:Text) => typeof t.title === "string" && t.title.length <= 200 &&
  typeof t.body === "string" && new TextEncoder().encode(t.body).length <= MAX_PAGE_BYTES;

export function recover(key:string, slug?:string): Draft | null {
  try {
    const data = readPageDraft(key);
    if (data && typeof data.slug === "string" && fits(data) && (!data.mine || fits(data.mine)) &&
        (slug ? typeof data.digest === "string" && data.slug === slug && /^[a-f0-9]{64}$/.test(data.digest) :
          /^page-[a-f0-9]{32}$/.test(data.slug) && data.digest === null)) {
      // Drafts saved before retry keys were introduced still need a stable key on retry.
      if (typeof data.idempotencyKey !== "string") data.idempotencyKey = crypto.randomUUID();
      return data;
    }
  } catch { /* Editing still works when local storage is unavailable. */ }
  return null;
}

// Measure off the page so a long document never collapses under the scroll position.
function paperHeight(field: HTMLTextAreaElement, text: string) {
  const measure = field.cloneNode(false) as HTMLTextAreaElement;
  measure.value = text;
  measure.tabIndex = -1;
  measure.style.cssText = `position:fixed;visibility:hidden;top:0;height:0;width:${field.clientWidth}px`;
  field.after(measure);
  const height = measure.scrollHeight;
  measure.remove();
  return height;
}

function sizeToText(field: HTMLTextAreaElement) {
  if (!CSS.supports("field-sizing: content")) {
    field.style.height = paperHeight(field, field.value) + "px";
    field.scrollTop = 0;
  }
}

function revealCaret(field: HTMLTextAreaElement, pane: HTMLElement) {
  if (!document.documentElement.hasAttribute("data-mobile-keyboard") || document.activeElement !== field) return;
  const bounds = pane.getBoundingClientRect(), rect = field.getBoundingClientRect();
  if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;
  const bottom = rect.top + paperHeight(field, field.value.slice(0, field.selectionEnd));
  const top = bottom - parseFloat(getComputedStyle(field).lineHeight);
  if (bottom > bounds.bottom) pane.scrollTop += bottom - bounds.bottom + 8;
  else if (top < bounds.top) pane.scrollTop += top - bounds.top - 8;
}

export function Writing({owner,project,original,cancel,saved}: {
  owner:string; project:string; original?:PageRead; cancel:() => void; saved?:(detail:PageRead, before:string) => void;
}) {
  const csrf = useContext(FormToken);
  const storage = draftKey(owner,project,original?.page.slug);
  const [base,setBase] = useState(original);
  const [draft,setDraft] = useState<Draft>(() => recover(storage,original?.page.slug) ?? (original ?
    {...fromPage(original.page), slug:original.page.slug, digest:original.page.digest} :
    {slug:"page-" + crypto.randomUUID().replaceAll("-",""),digest:null,title:"",body:""}));
  const [reviewing, review] = useState(false);
  const restore = useRef<[number, number] | null>(null);
  const [preview,show] = useState(false);
  const [message,say] = useState("");
  const [copyText,setCopyText] = useState("");
  const [warning,warn] = useState("");
  const [busy,setBusy] = useState(false);
  const mounted = useRef(false);
  const pending = useRef(false);
  const current = base?.page;
  const conflict = current && draft.digest !== current.digest ? current : null;
  const dirty = !!draft.mine || !!conflict || (current ? draft.title !== current.frontmatter.title || draft.body !== current.body : !!(draft.title || draft.body));
  const title = draft.title.trim();
  const valid = !busy && !conflict && title && (!current || title !== current.frontmatter.title || draft.body !== current.body);
  const ref = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLTextAreaElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const writing = !preview && !conflict;
  useLayoutEffect(() => {
    const body = ref.current, name = heading.current, scroll = pane.current;
    if (!writing || !body || !name || !scroll) return;
    const resize = () => {
      sizeToText(name);
      sizeToText(body);
      revealCaret(document.activeElement === name ? name : body, scroll);
    };
    (current ? body : name).focus({preventScroll:true});
    const observer = new ResizeObserver(resize);
    observer.observe(scroll);
    return () => observer.disconnect();
  }, [writing, current]);

  useLayoutEffect(() => { if (heading.current) sizeToText(heading.current); }, [draft.title, writing]);
  useLayoutEffect(() => { if (ref.current) sizeToText(ref.current); }, [draft.body, writing]);

  function endOfPage(y: number) {
    const body = ref.current;
    if (!body || body.disabled || y < body.getBoundingClientRect().bottom) return;
    body.focus({preventScroll:true});
    body.setSelectionRange(body.value.length, body.value.length);
    revealCaret(body, pane.current!);
  }

  useLayoutEffect(() => {
    const end = () => { mounted.current = false; cancel(); };
    const restored = (event:PageTransitionEvent) => {
      if (event.persisted && dirty && !recover(storage,original?.page.slug)) end();
    };
    window.addEventListener(draftsEnded,end);
    window.addEventListener("pageshow",restored);
    return () => {
      window.removeEventListener(draftsEnded,end);
      window.removeEventListener("pageshow",restored);
    };
  },[cancel,dirty,storage,original?.page.slug]);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => {
    if (!dirty) return;
    const leave = (event:BeforeUnloadEvent) => {
      if (mounted.current) { event.preventDefault(); event.returnValue = true; }
    };
    window.addEventListener("beforeunload",leave);
    return () => window.removeEventListener("beforeunload",leave);
  },[dirty]);

  function change(next:Draft, latest = current) {
    if (!fits(next)) { say("Use up to 200 characters for the title and keep the page under 256 KB."); return; }
    next = {...next, idempotencyKey:crypto.randomUUID()};
    setCopyText("");
    setDraft(next);
    say("");
    try {
      if (!next.mine && next.digest === (latest?.digest ?? null) && next.title === (latest?.frontmatter.title ?? "") &&
          next.body === (latest?.body ?? "")) storePageDraft(storage,null);
      else storePageDraft(storage,next);
      warn("");
    } catch { warn("Draft not saved here. Copy before leaving."); }
  }
  useLayoutEffect(() => {
    if (restore.current) ref.current?.setSelectionRange(...restore.current);
    restore.current = null;
  }, [draft]);
  function insert(field: HTMLTextAreaElement, text: string, start = text.length, length = 0) {
    const at = field.selectionStart;
    const body = field.value.slice(0, at) + text + field.value.slice(field.selectionEnd);
    if (!fits({ title: draft.title, body })) { say(PAGE_TOO_LARGE); return; }
    field.focus({ preventScroll: true });
    // Native editing keeps a single undo step for paste and keyboard shortcuts.
    if (!document.execCommand?.("insertText", false, text)) {
      restore.current = [at + start, at + start + length];
      change({ ...draft, body });
    }
    if (field.value === body) field.setSelectionRange(at + start, at + start + length);
  }

  function format(style: Parameters<typeof formatSelection>[1]) {
    const field = ref.current;
    if (!field || field.disabled) return;
    if (style === "table" && field.selectionStart !== field.selectionEnd) {
      const selection = field.value.slice(field.selectionStart, field.selectionEnd);
      if (!pastedTable(selection)) { say("Can’t convert this selection. Place the cursor to insert a blank table."); return; }
    }
    const edit = formatSelection(field, style);
    insert(field, edit.text, edit.start, edit.length);
  }

  async function copy() {
    const text = documentText(conflict ? draft : draft.mine ?? draft);
    try { await navigator.clipboard.writeText(text); say("Copied."); }
    catch { setCopyText(text); say("Select your text and copy it."); }
  }
  function discard() {
    if (pending.current || (dirty && !confirm("Discard your unsaved changes?"))) return;
    try { storePageDraft(storage,null); } catch { /* Storage disabled. */ }
    cancel();
  }
  async function save() {
    if (!valid || pending.current) return;
    pending.current = true;
    setBusy(true);
    say("");
    try {
      const path = current ? api + "/" + encodeURIComponent(draft.slug) : api;
      const response = await pageRequest(path, {
        method:"POST", headers:keyed({"content-type":"application/json","x-csrf-token":csrf}),
        body:JSON.stringify({project, draftScope:owner, title, body:draft.body, idempotencyKey:draft.idempotencyKey,
          ...(current ? {expectedDigest:draft.digest,rationale:"Edited in Canvas."} : {slug:draft.slug,rationale:"Created in Canvas."})}),
      });
      if (!mounted.current) return;
      if (response.status === 409) {
        const reason = await response.json().then(value => value?.error, () => null);
        if (reason !== "stale" && reason !== "exists") {
          say(reason === "history" ? "Couldn’t save version history. Your draft is still here. Check storage and try again." :
            reason === "pages-folder" ? "Check the project’s Pages folder and try again." :
            reason === "different-edit" ? "Copy your text and reopen the page to check what was saved." :
            "Copy your text, reconnect to Toolroll, then save again.");
          return;
        }
        if (!mounted.current) return;
        const detail = await read(draft.slug,project);
        if (!mounted.current) return;
        if (!detail.canEdit || detail.draftScope !== owner || detail.project.id !== project || detail.page.slug !== draft.slug) throw Error();
        setBase(detail);
        show(false);
        return;
      }
      if (!response.ok) {
        say(response.status === 403 ? "You can’t save this page. Copy your text before leaving." :
          response.status === 413 ? PAGE_TOO_LARGE :
          response.status === 400 ? "Check the title and shorten the page, then save again." :
          "Couldn’t save. Check your connection and try again.");
        return;
      }
      const result = await response.json();
      if (!mounted.current) return;
      if (!result.ok || result.project.id !== project || result.page.slug !== draft.slug || result.draftScope !== owner ||
          result.page.frontmatter.title !== title || result.page.body !== draft.body) throw Error();
      try {
        const stored = recover(storage,original?.page.slug);
        if (stored?.slug === draft.slug && stored.title === draft.title && stored.body === draft.body) storePageDraft(storage,null);
      } catch { /* Storage disabled. */ }
      mounted.current = false;
      if (saved && current && original) saved({...result, links:[], backlinks:[]}, savedText(current));
      else {
        if (!current) {
          try { sessionStorage.setItem("toolroll.createdPage",owner + project + result.page.digest); } catch { /* Optional comparison. */ }
        }
        loadDocument(pageLink(project,draft.slug));
      }
    } catch { say("Couldn’t confirm the save. Check your connection."); }
    finally { pending.current = false; setBusy(false); }
  }
  useLayoutEffect(() => {
    const keys = (event:KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      const saving = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s";
      if (!saving && !canvasEscape(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (saving) void save(); else discard();
    };
    window.addEventListener("keydown",keys,true);
    return () => window.removeEventListener("keydown",keys,true);
  });

  const meta = conflict?.frontmatter;
  const time = meta?.updated_at && threadWhen(meta.updated_at);
  return <div className="cv-writing" data-page-dirty={dirty || undefined} data-draft-unsaved={!!warning || undefined}>
    <header className="cv-top">
      <KButton variant="ghost" label="Cancel" disabled={busy} onClick={discard} />
      {(conflict || draft.mine || warning || message) && <KButton variant="ghost" label={draft.mine && !conflict ? "Copy earlier draft" : "Copy mine"}
        onClick={() => void copy()} />}
      {conflict ? <KButton variant="primary" label="Edit latest" onClick={() => {
        change({...fromPage(conflict), slug:draft.slug, digest:conflict.digest, mine:{title:draft.title, body:draft.body}},conflict);
      }} /> : <>
        <KButton variant="ghost" label={preview ? "Write" : "Preview"} onClick={() => { review(false); show(!preview); }} />
        <KButton variant="primary" label="Save" disabled={!valid} busy={busy && "Saving…"} onClick={() => void save()} />
      </>}
    </header>
    <div className="cv-feedback">
      <div role="status" className="cv-note">{[warning,message].filter(Boolean).join(" ")}</div>
      {copyText && <textarea className="cv-copy-text" readOnly aria-label="Your draft" autoFocus onFocus={e => e.target.select()} value={copyText} />}
    </div>
    <div key={conflict?.digest} ref={pane} className="cv-body" onClick={e => {
      if (e.target === e.currentTarget || e.target === ref.current?.parentElement) endOfPage(e.clientY);
    }}><div className="cv-paper">
      {conflict && meta ? <>
        <p className="cv-note" role="alert">{meta.updated_by || "Someone"} saved a new version.{time && " · " + time}</p>
        <p className="cv-comparison">Changes from their version to yours</p>
        <Changes base={{state:"edit",body:savedText(conflict)}} current={documentText(draft)} option="" />
      </> : preview ? <>
        <h1 className="cv-title">{draft.title}</h1>
        {current && dirty && <details className="cv-revisions" onToggle={e => review(e.currentTarget.open)}>
          <summary>Review changes</summary>
          {reviewing && <Changes base={{state:"edit",body:savedText(current)}} current={documentText(draft)} option="" paged />}
        </details>}
        <Preview text={draft.body} project={project} />
      </> : <>
        <textarea ref={heading} rows={1} className="cv-title" aria-label="Title" placeholder="Title" maxLength={200}
          disabled={busy} value={draft.title} onChange={e => change({...draft,title:e.target.value.replace(/[\r\n]/g,"")})}
          onSelect={e => revealCaret(e.currentTarget, pane.current!)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); ref.current?.focus(); } }} />
        <textarea ref={ref} rows={1}
          onKeyDown={e => {
            if (!(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing || e.altKey || e.shiftKey) return;
            const key = e.key.toLowerCase();
            if (key !== "b" && key !== "i") return;
            e.preventDefault();
            format(key === "b" ? "bold" : "italic");
          }}
          onPaste={e => {
            const field = e.currentTarget;
            const text = e.clipboardData.getData("text/plain");
            if (text.length > MAX_PAGE_BYTES || !text.includes("\t")) return;
            const before = field.value.slice(0, field.selectionStart);
            const after = field.value.slice(field.selectionEnd);
            if ((before && !before.endsWith("\n")) || (after && !after.startsWith("\n"))) return;
            // Leave pasted source code intact inside fenced blocks.
            let fence = "";
            for (const line of before.split("\n")) {
              const marker = pageFence(line, fence);
              if (marker) fence = fence ? "" : marker;
            }
            if (fence) return;
            const table = pastedTable(text);
            if (!table) return;
            e.preventDefault();
            insert(field, table + "\n");
          }} className="cv-text" aria-label="Markdown" placeholder="Write in Markdown"
          onSelect={e => revealCaret(e.currentTarget, pane.current!)}
          disabled={busy} value={draft.body} onChange={e => change({...draft,body:e.target.value})} />
      </>}
    </div></div>
    {writing && <div className="cv-format" role="group" aria-label="Formatting">
          {(["heading", "bold", "italic", "table"] as const).map(style =>
            <button type="button" key={style} disabled={busy} onMouseDown={e => e.preventDefault()} onClick={() => format(style)}
              aria-label={style === "table" ? "Insert table" : style === "heading" ? "Heading" : style === "bold" ? "Bold" : "Italic"}>
              {style === "heading" ? "H2" : style === "bold" ? <strong>B</strong> : style === "italic" ? <em>I</em> : "Table"}
            </button>)}
        </div>}
  </div>;
}

export function NewPage({project,owner,cancel}: {project:string;owner:string;cancel:() => void}) {
  return <section className="cv-pane" data-library data-canvas-pane="" aria-label="Canvas">
    <Writing {...{project,owner,cancel}} />
  </section>;
}
