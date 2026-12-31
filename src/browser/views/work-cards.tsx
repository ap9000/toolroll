/** Home's waiting items. Only the current slide mounts the task read and its controls. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BrowserHomeRow, BrowserResultPanel, BrowserResultShot, BrowserTaskRow, BrowserTaskView } from "../../browser-workspace.js";
import type { DetailMark, TaskStatus } from "../../task-status.js";
import { VOCABULARY } from "../../design/vocabulary.js";
import { KIcon, KButton, KOverlay, RowStatusGlyph } from "../ui/kit/index.js";
import { WithCode } from "./task-facts.js";

export type Item = { id: string; title: string; href: string; meta: string; detail: string | null; chip: BrowserTaskRow["word"]; act: string;
  home: BrowserHomeRow | null; task: BrowserTaskRow | null };

/** A list preview can end mid-word. Never present that fragment as the goal. */
export function answerOf(text?: string | null): string {
  const line = text?.trim().replace(/\s+/g, " ") ?? "";
  const first = line.match(/^.*?[.!?]["’”)]?(?=\s|$)/)?.[0] ?? line;
  return /(?:…|\.\.\.)$/.test(first) ? "" : first;
}

type Fact = { mark: DetailMark; label: string; text: string };

function reviewOf(panel: BrowserResultPanel | null, retry: boolean): Fact | null {
  const review = panel?.checks?.reviewRetry?.state;
  const fact = (mark: DetailMark, text: string): Fact => ({ label: "Review", mark, text });
  if (retry || review === "retryable" || review === "exhausted") return fact("failed", "Failed");
  if (panel?.checks?.reviewConflict) return fact("note", "Conflicting findings");
  if (review === "queued" || review === "running") return fact("running", review === "queued" ? "Queued" : "Running");
  if (panel?.checks?.acceptedLine?.humanReview) return fact("ok", "Accepted");
  if (panel?.youCheck?.items.length) return fact("note", "Needs your confirmation");
  return review === "succeeded" ? fact("ok", "Completed") : null;
}

export function CardTitle({ item, title = item.title, status, facts }: {
  item: Item; title?: string; status?: TaskStatus | null; facts?: Fact[];
}) {
  const failed = item.chip.tone === "failed" || status?.check === "failed" || status?.headline === "Failed" || facts?.some(one => one.mark === "failed");
  const verified = status === undefined ? !!item.task?.reviewCheck :
    status?.check === "passed" && !facts?.some(one => one.mark !== "ok" && one.mark !== "none");
  return <h2 className="so-open-t"><RowStatusGlyph tone={failed ? "failed" : item.chip.tone || (item.home ? "ask" : "")} word={status?.headline ?? item.chip.word} verified={!failed && verified} /><span>{title}</span></h2>;
}

export function kindOf(item: Item) {
  const ask = item.home?.ask;
  return ask === "review" ? "Result" : ask === "wrong" || ask === "setup" || ask === "other" ? "Attention" : "Decision";
}

const priority = { failed: 0, note: 1, running: 2, none: 2, ok: 3 };
const { marks, status: states } = VOCABULARY;
const factsByMark = { failed: marks.failed, note: states.needsYou, running: marks.running, ok: marks.passed };

export function factsOf(item: Item, status?: TaskStatus | null, view?: BrowserTaskView): Fact[] {
  const facts: Fact[] = (status?.details ?? [])
    .filter(one => !(one.key === "pull-request" && one.text === "None"))
    .map(one => ({ ...one, mark: one.key === "checks" && status?.check === "failed" ? "failed" : one.mark }));
  const selected = view?.result?.current && !view.historical ? view.result.selected : null;
  if (!status?.details?.some(one => one.key === "checks")) {
    const check = status?.check;
    const text = selected ? selected.checks?.detail : item.task?.reviewCheck;
    if (text) {
      const mark = check === "failed" ? "failed" : check === "running" ? "running" : selected?.checks?.problem ? "note"
        : check === "passed" || (!selected && item.task?.reviewCheck) ? "ok" : "none";
      facts.push({ label: "Checks", text, mark });
    }
  }
  if (selected) {
    const panel = selected.panel;
    const requirements = panel?.requirements;
    if (requirements && requirements.total && !status?.details?.some(one => one.key === "requirements")) {
      const { met, total } = requirements;
      facts.push({ label: "Requirements", mark: met === total ? "ok" : "note", text: `${met} of ${total} met` });
    }
    const review = reviewOf(panel, !!selected.retryReview);
    if (review) facts.push(review);
  }
  for (const label of item.home?.plan?.facts ?? []) facts.push({ label, mark: "none", text: "" });
  return facts.sort((a, b) => priority[a.mark] - priority[b.mark]);
}

export function CardFacts({ item, view, status, facts = factsOf(item, status, view) }: {
  item: Item; view?: BrowserTaskView; status?: TaskStatus | null; facts?: Fact[];
}) {
  const diff = item.task?.diff;
  const pr = view?.ship?.pr ?? status?.details?.find(one => one.key === "pull-request")?.text.match(/^#(\d+)/)?.[1];
  const refs = [item.home?.project ?? item.task?.project ?? view?.project, pr && `PR #${pr}`, item.home?.age.replace(/ ago$/, "")].filter(Boolean).join(" · ");
  return <>
    <div className="so-card-facts">
      {facts.map(({ mark, label, text }, i) => <span key={i} data-fact={mark} title={[label, text].filter(Boolean).join(" · ")}>
        {mark !== "none" && <KIcon mark={factsByMark[mark]} small />}
        {label === "Checks" && text && mark !== "failed" ? <span data-work-checks>{text}</span>
          : <>{label}{text && mark !== "failed" && <span className={mark === "ok" ? "k-sr" : undefined}> {text}</span>}</>}
      </span>)}
      <span className="so-card-refs">{diff && <><span className="so-work-diff"><span>+{diff.additions}</span> <span>−{diff.deletions}</span></span>{refs && " · "}</>}{refs}</span>
    </div>
    {facts.filter(one => one.mark === "failed").map(one => <p key={one.label} className="so-work-checks is-problem">{one.label} · {one.text}</p>)}
  </>;
}

export function CardPictures({ run, shots }: { run: number; shots: BrowserResultShot[] }) {
  const [open, setOpen] = useState<{ at: number; trigger: HTMLElement } | null>(null);
  const [missing, setMissing] = useState<ReadonlySet<number>>(() => new Set());
  const picture = (shot: BrowserResultShot) => missing.has(shot.artifactId)
    ? <span className="k-note">Picture unavailable</span>
    : <img src={`/r/${run}/evidence/${shot.artifactId}`} alt={shot.caption}
        onError={() => setMissing(ids => new Set([...ids, shot.artifactId]))} />;
  const current = open && shots[open.at];
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const at = open.at + (event.key === "ArrowRight" ? 1 : -1);
      if (shots[at]) setOpen({ ...open, at });
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open, shots]);
  return <div className="so-card-pics">
    {shots.slice(0, 6).map((shot, at) => <a key={shot.artifactId} href={`/r/${run}/evidence/${shot.artifactId}`} aria-label={missing.has(shot.artifactId) ? "Picture unavailable" : shot.caption || `Picture ${at + 1}`}
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey) return;
        event.preventDefault(); setOpen({ at, trigger: event.currentTarget });
      }}>{picture(shot)}</a>)}
    {shots.length > 6 && <KButton label={`+${shots.length - 6}`} onClick={event => setOpen({ at: 6, trigger: event.currentTarget })} />}
    {open && current && <KOverlay kind="sheet" title={`Picture ${open.at + 1} of ${shots.length}`} trigger={open.trigger} onClose={() => setOpen(null)}>
      <div className="so-card-viewer">{picture(current)}<p>{current.caption}</p>
        {shots.length > 1 && <Pager index={open.at} count={shots.length} noun="picture" go={at => setOpen({ ...open, at })} />}
      </div>
    </KOverlay>}
  </div>;
}

function Pager({ index, count, noun, go, children, items }: { items?: Item[]; index: number; count: number; noun: string; go: (at: number) => void; children?: ReactNode }) {
  // Avoid duplicating the whole inbox in the initial document. Pointer and keyboard both need options before opening.
  const [opened, setOpened] = useState(false);
  return <div className="so-card-pager">
    {children}
    <KButton iconOnly="back" label={`Previous ${noun}`} disabled={index === 0} onClick={() => go(index - 1)} />
    {items && count > 1 ? <label className="so-card-jump">
      <span aria-live="polite">{index + 1} of {count} ▾</span>
      <select aria-label="Jump to decision" value={cardIdentity(items[index]!)}
        onPointerDown={() => setOpened(true)} onFocus={() => setOpened(true)}
        onChange={event => go(items.findIndex(item => cardIdentity(item) === event.currentTarget.value))}>
        {opened && Array.from(new Set(items.map(kindOf)), kind => <optgroup key={kind} label={kind}>
          {items.map((item, at) => kindOf(item) === kind && <option key={cardIdentity(item)} value={cardIdentity(item)}>
            {at + 1}. {item.title}
          </option>)}
        </optgroup>)}
      </select>
    </label> : <span aria-live="polite" aria-atomic="true">{index + 1} of {count}</span>}
    <KButton iconOnly="back" className="so-card-next" label={`Next ${noun}`} disabled={index + 1 === count} onClick={() => go(index + 1)} />
  </div>;
}

function Preview({ item }: { item: Item }) {
  const answer = answerOf(item.detail ?? item.home?.line);
  return <div className="so-card-preview">
    <span className="so-open-k">{kindOf(item)}</span>
    <CardTitle item={item} />
    {answer && <p className="so-open-x"><WithCode text={answer} /></p>}
    <CardFacts item={item} />
  </div>;
}

/** Keep selection by id when the list changes. A new wait on the same task can have its own timestamp or run. */
export const cardIdentity = (item: Item) => JSON.stringify([item.id, item.home?.ask, item.home?.at, item.home?.question, item.home?.action?.href]);

export function WorkCards({ items, active, narrow, choose, collapsed, collapse, children }: {
  collapsed: string | null; collapse: (id: string | null) => void;
  items: Item[]; active: Item; narrow: boolean; choose: (id: string) => void; children: ReactNode;
}) {
  const index = items.indexOf(active);
  const current = cardIdentity(active);
  const previous = useRef({ index, id: current });
  const snapped = useRef<string | null>(null);
  const direction = current === previous.current.id || current === snapped.current ? undefined : index < previous.current.index ? "back" : "forward";
  const track = useRef<HTMLDivElement>(null);
  const [seen] = useState(() => new Set(items.map(cardIdentity)));
  const unseen = items.filter(one => one !== active && !seen.has(cardIdentity(one)));
  const small = current === collapsed;
  const go = (at: number) => {
    const item = items[at];
    if (item && at !== index) choose(item.id);
  };
  useLayoutEffect(() => {
    if (current !== previous.current.id) collapse(null);
    previous.current = { index, id: current };
    snapped.current = null;
    seen.add(current);
    const el = track.current;
    const slide = el?.children[index];
    if (narrow && el && slide instanceof HTMLElement) el.scrollLeft = slide.offsetLeft;
  }, [current, index, narrow, seen, collapse]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (!["ArrowLeft", "ArrowRight", "[", "]"].includes(event.key)) return;
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing ||
        document.querySelector('[role="dialog"][aria-modal="true"]') ||
        (event.target instanceof Element && event.target.closest("input,textarea,select,[contenteditable],[role=tablist],[role=menu]"))) return;
      event.preventDefault();
      go(index + (event.key === "ArrowRight" || event.key === "]" ? 1 : -1));
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  return <section className="so-card-deck" aria-label="Decisions">
    <Pager items={items} noun="card" index={index} count={items.length} go={go}>
      {unseen.length > 0 && <KButton data-new-cards="" label={`${unseen.length} new`} onClick={() => go(items.indexOf(unseen[0]!))} />}
      <span className="k-grow" />
      <KButton data-minimise="" variant="ghost" iconOnly={small ? "plus" : "minus"} label={small ? "Expand card" : "Minimise card"} aria-expanded={!small} onClick={() => collapse(small ? null : current)} />
    </Pager>
    <div ref={track} className="so-work-cards" onScroll={event => {
      const el = event.currentTarget;
      if (!narrow || !el.clientWidth || items.length < 2) return;
      // Read the snapped element itself. Fractional slide widths accumulate rounding error over a long list.
      const at = Math.round(el.scrollLeft / ((el.scrollWidth - el.clientWidth) / (items.length - 1)));
      const slide = el.children[at] as HTMLElement | undefined;
      if (at !== index && slide && items[at] && Math.abs(el.scrollLeft - slide.offsetLeft) < 2) {
        snapped.current = cardIdentity(items[at]);
        go(at);
      }
    }}>
      {(narrow ? items : [active]).map((item, at) => item === active
        ? <article key={cardIdentity(item)} className="so-work-slide" aria-label={item.title} data-card={item.id} data-work-panel="" data-slide={direction}>
            {small && <CardTitle item={item} />}
            <div className="so-card-content" hidden={small}>{children}</div>
          </article>
        : <article key={cardIdentity(item)} className="so-work-slide" inert>{Math.abs(index - at) === 1 && <Preview item={item} />}</article>)}
    </div>
    {narrow && <noscript>{items.map(item => <p key={item.id}><a href={item.home?.action?.href ?? item.href}>{item.title}</a></p>)}</noscript>}
  </section>;
}
