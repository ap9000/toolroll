/** The one result page, rebuilt with shadcn/ui and titled with the task: its
 * status (one sentence, the facts, a line per caveat), then the evidence
 * (Summary / Changes / Checks), each item a person checks with its own
 * evidence, then the decision (exactly one ink act that resolves the result,
 * never navigation; Accept and finish completes the task in one request), the
 * feedback form, then Details with the raw run record. The list of results
 * sits one tap away in the header. Tab contents, the diff and the feedback
 * form stay the server's own HTML; the page script binds to the same data
 * attributes and ids it always has. */
import { Alert, Badge, BeforeAfterProof, Button, cn, PostForm } from "../ui/index.js";
import { pairBeforeAfterShots } from "../../card-presentation.js";
import { AlertTriangle, Check, ChevronDown, ChevronRight } from "lucide-react";
import { useContext, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BrowserCheckItem, BrowserResultPanel, BrowserResultView } from "../../browser-workspace.js";
import { ACCEPT_NEEDS_REASON, acceptWithChecksOf, requirementsWordsOf, resultActsOf, type ResultActKind, type ResultActs } from "../../result-acts.js";
import { toneOf } from "./tone.js";
import { RecheckStoppedForm, RebuildForm, StatusDetails, StatusHeadline, statusWhyLines } from "./status-summary.js";
import { ResultStatusAct, ResultStatusWarnings, RetryForm } from "./task-view.js";
import { threadWhen, whenTitle } from "./when.js";
import { KButton, KInput, KLinkButton } from "../ui/kit/index.js";
import { AgentReport } from "./agent-report.js";
import { showContextItems } from "../work/result.js";
import {
  ChangesView,
  ChecksView,
  FamilyHistory,
  LearningSection,
  RequestChangesSection,
  ResultIntentBody,
  ResultNextControl,
  SummaryView,
  WorkspaceResult,
} from "./result-panel-parts.js";
export { WorkspaceResult };

type Selected = NonNullable<BrowserResultView["selected"]>;

const DOT: Record<string, string> = {
  attention: "bg-attention", danger: "bg-destructive", info: "bg-info", success: "bg-success", neutral: "bg-muted-foreground", warning: "bg-muted-foreground",
};


function Card({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("bg-card text-card-foreground flex flex-col gap-6 rounded-card border border-border p-6 shadow-xs phone:gap-4 phone:p-4", className)} {...props} />;
}

/** The one formatter (when-html.ts), in the viewer's zone. */
const shortWhen = (iso: string): string => threadWhen(iso);

function ResultsMenu({ view }: { view: BrowserResultView }) {
  const [open, setOpen] = useState(false);
  if (view.results.length === 0) return null;
  return <div className="relative">
    <Button type="button" variant="outline" size="sm" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen(v => !v)}>
      Results <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">{view.results.length}</span>
      {view.attention > 0 && <span className="rounded-full bg-attention px-1.5 text-xs tabular-nums text-on-attention" title={`${view.attention} need your attention`}>{view.attention}</span>}
      <ChevronDown />
    </Button>
    {open && <div role="menu" className="absolute right-0 z-30 mt-1 max-h-[70vh] w-80 overflow-y-auto rounded-md border border-border bg-card p-1 shadow-md">
      {view.attention > 0 && <p className="px-2 py-1.5 text-xs font-medium text-attention">{view.attention} need{view.attention === 1 ? "s" : ""} your attention</p>}
      {view.results.map(row => <a
        key={row.href}
        role="menuitem"
        href={row.href}
        onClick={() => setOpen(false)}
        aria-current={row.current ? "page" : undefined}
        className={cn("flex items-start gap-2.5 rounded-sm px-2 py-1.5 text-sm hover:bg-accent", row.current && "bg-accent")}
      >
        <span aria-hidden="true" className={cn("mt-1.5 size-2 shrink-0 rounded-full", row.status === null ? "bg-muted-foreground" : DOT[toneOf(row.status.tone)])} />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate", row.needsYou ? "font-semibold" : "font-medium")}>{row.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {[row.status?.label, ...row.notes, shortWhen(row.at)].filter(Boolean).join(" · ")}
          </span>
        </span>
      </a>)}
      {view.capped !== null && <>
        <hr className="my-1 border-border" />
        <p className="px-2 py-1.5 text-xs font-normal text-muted-foreground">Showing the newest {view.capped}; older results open from their task.</p>
      </>}
    </div>}
  </div>;
}

/** A report that doesn't match its changes is a caution, never a quiet success: an ink caution mark whatever the status tone. */
export function MismatchHeadline({ headline }: { headline: string }) {
  return <h2 className="flex items-center gap-2.5 text-lg font-semibold leading-snug" data-mismatch-headline>
    <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-foreground" />{headline}
  </h2>;
}

/** The status card: the headline, one sentence, the facts rows, then any caveat as one line of its own.
 * No acts here: the result's acts sit together in the decision row. */
function StatusCard({ selected, acts, answers, bare = false }: { selected: Selected; acts: ResultActs; answers: Answers; bare?: boolean }) {
  const { panel, checks } = selected;
  // A fact row's action that only reopens this same page is dropped; links to its Checks tab or a section stay.
  const same = (href: string | null): boolean => {
    if (href === null) return false;
    const to = new URL(href, "http://console.invalid");
    return to.pathname === "/review" && to.searchParams.get("result") === selected.taskId && !to.searchParams.has("tab") && to.hash === "";
  };
  // Requirements count each Looks right as met the moment it is pressed.
  const counted = panel?.requirements == null || panel.youCheck == null ? null
    : requirementsWordsOf(panel.requirements, [...answers.values()].filter(one => one === "right").length, [...answers.values()].filter(one => one === "not-right").length);
  const status = panel?.status == null ? null
    : { ...panel.status, details: panel.status.details.map(one => {
        const row = counted !== null && one.key === "requirements" && one.text !== "Unverified"
          ? { ...one, text: counted.text, mark: counted.done ? "ok" as const : counted.short ? one.mark === "ok" ? "note" as const : one.mark : "none" as const } : one;
        return row.action !== null && same(row.action.href) ? { ...row, action: null } : row;
      }) };
  const tone = toneOf(selected.status.tone);
  // A form that resolves a Needs you (Build again, Check again) keeps the need's own sentence; otherwise what happened.
  const needForm = acts.primary === "rebuild" || acts.primary === "recheck-stopped";
  const sentence = selected.noRun ?? (panel !== null && !needForm ? panel.outcome : status?.sentence ?? panel?.outcome ?? "");
  const mismatch = selected.mismatch;
  // A disagreement the mismatch rows already name is said once, there.
  const caveats = [...new Set([
    ...(status === null && checks?.problem === true ? [checks.detail] : []),
    ...(selected.problem === null ? [] : [selected.problem]),
    ...(panel?.attention ?? []),
  ])].filter(one => mismatch === null || !mismatch.said.includes(one));
  const failed = status?.headline === "Failed";
  // On a task page the task's header already says the status, its sentence and facts: what is the result's own —
  // that its report doesn't match its changes, each disagreement, and every caveat — still shows, and only that.
  if (bare) {
    if (mismatch === null && caveats.length === 0) return null;
    return <Card data-result-warnings aria-label="What to know about this result">
      {mismatch?.headline != null && <MismatchHeadline headline={mismatch.headline} />}
      {mismatch !== null && mismatch.rows.length > 0 && <Alert tone={failed ? "error" : "info"}><AlertTriangle aria-hidden="true" /><ul aria-label="What doesn't match" className="flex flex-col gap-1.5" data-mismatches={mismatch.rows.length}>
        {mismatch.rows.map((one, index) => <li key={index} data-mismatch className="min-w-0 [overflow-wrap:anywhere]">
          <span>
            {one.text}{one.path !== null && one.absent && <> <code className="font-mono text-xs">{one.path}</code> <span className="text-muted-foreground" data-mismatch-absent>— not in the saved changes</span></>}
            {one.href !== null && (one.path !== null || one.noteLabel !== null) && <> · <a href={one.href} data-mismatch-lines className={cn("font-medium text-foreground/80 underline decoration-border underline-offset-4 hover:decoration-muted-foreground", one.path !== null && "font-mono text-xs")}>{one.path !== null ? `${one.path}${one.lines === null ? "" : `, ${one.lines}`}` : one.noteLabel}</a></>}
          </span>
        </li>)}
      </ul></Alert>}
      {caveats.length > 0 && <Alert tone={failed ? "error" : "info"}><AlertTriangle aria-hidden="true" /><ul className="flex flex-col gap-1" aria-label="Caveats" data-result-attention={caveats.length}>
        {caveats.map(one => <li key={one} data-caveat className="min-w-0 [overflow-wrap:anywhere]">{one}</li>)}
      </ul></Alert>}
    </Card>;
  }
  // The task's status marker (data-work-status), as the task page's box and chat's summary carry it.
  return <Card data-result-status={selected.status.token} data-work-status={panel?.headVerdict?.statusToken} data-headline={status?.headline ?? selected.status.label} aria-label="Result status" className={cn(status?.headline === "Needs you" && "border-wait")}>
    <div className="min-w-0">
      {/* The blocking fact is the headline: the report doesn't match the changes. */}
      {mismatch?.headline != null ? <MismatchHeadline headline={mismatch.headline} />
        : status !== null ? <StatusHeadline status={status} />
        : <h2 className="flex items-center gap-2.5 text-lg font-semibold leading-snug">
            <span aria-hidden="true" className={cn("size-2.5 shrink-0 rounded-full", DOT[tone])} />{selected.status.label}
          </h2>}
      {sentence !== "" && <p className={cn("mt-1.5 max-w-[75ch] text-sm", selected.failure != null ? "text-foreground" : "text-muted-foreground")} data-result-sentence
        {...(selected.failure != null ? { "data-failure-reason": "" } : {})}>{sentence}</p>}
      {/* A failed build: the evidence behind what it missed, and that exact log line when a check failed. */}
      {selected.failure != null && (selected.failure.evidence !== null || selected.failure.link !== null) && <p className="mt-1 max-w-[75ch] text-body text-muted-foreground" data-failure-evidence>
        {selected.failure.evidence !== null && <span className="[overflow-wrap:anywhere]">{selected.failure.evidence}</span>}
        {selected.failure.link !== null && <>{selected.failure.evidence !== null && " "}<a href={selected.failure.link.href} data-failure-log className={META_LINK}>{selected.failure.link.label}</a></>}
      </p>}
    </div>
    {mismatch !== null && mismatch.rows.length > 0 && <Alert tone={failed ? "error" : "info"}><AlertTriangle aria-hidden="true" /><ul aria-label="What doesn't match" className="flex flex-col gap-1.5" data-mismatches={mismatch.rows.length}>
      {mismatch.rows.map((one, index) => <li key={index} data-mismatch className="min-w-0 [overflow-wrap:anywhere]">
        <span>
          {one.text}{one.path !== null && one.absent && <> <code className="font-mono text-xs">{one.path}</code> <span className="text-muted-foreground" data-mismatch-absent>— not in the saved changes</span></>}
          {one.href !== null && (one.path !== null || one.noteLabel !== null) && <> · <a href={one.href} data-mismatch-lines className={cn("font-medium text-foreground/80 underline decoration-border underline-offset-4 hover:decoration-muted-foreground phone:-my-3 phone:inline-block phone:py-3", one.path !== null && "font-mono text-xs")}>{one.path !== null ? `${one.path}${one.lines === null ? "" : `, ${one.lines}`}` : one.noteLabel}</a></>}
        </span>
      </li>)}
    </ul></Alert>}
    {status !== null && <StatusDetails status={status} />}
    {caveats.length > 0 && <Alert tone={failed ? "error" : "info"}><AlertTriangle aria-hidden="true" /><ul className="flex flex-col gap-1" aria-label="Caveats" data-result-attention={caveats.length}>
      {caveats.map(one => <li key={one} data-caveat className="min-w-0 [overflow-wrap:anywhere]">{one}</li>)}
    </ul></Alert>}
  </Card>;
}

/** Not right: the request form opens with the item quoted, ready for the why. The quote rides in the form's own
 * filled-in field, shown as sent with the note, never in the person's box (one-workspace S5: only what they type is
 * ever quoted as theirs). */
function requestChange(statement: string) {
  const form = document.getElementById("comment-form");
  const box = form?.querySelector<HTMLTextAreaElement>("textarea[name=note]") ?? null;
  const context = form?.querySelector<HTMLInputElement>("input[name=context]") ?? null;
  const shell = form?.closest("details") ?? null;
  if (shell !== null && !shell.open) shell.open = true;
  if (box === null || context === null) { window.location.hash = "request-changes"; return; }
  // One item per line, joining what is already there (the same one again changes nothing).
  const quote = `Not right: “${statement.replace(/\s+/g, " ")}”`;
  const items = context.value.split("\n").filter(one => one.trim() !== "");
  if (!items.includes(quote)) items.push(quote);
  context.value = items.join("\n");
  const line = form?.querySelector<HTMLElement>("[data-request-context-line]") ?? null;
  if (line !== null) showContextItems(line, context.value);
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

/** The changed lines an item cites, wrapped: a phone never scrolls sideways to read them. */
export function Excerpt({ excerpt, changesHref }: { excerpt: BrowserCheckItem["excerpts"][number]; changesHref: string | null }) {
  return <figure className="overflow-hidden rounded-md border border-border" data-check-excerpt={excerpt.path}>
    <figcaption className="flex flex-wrap items-baseline gap-x-2 border-b border-border bg-muted px-3 py-1.5 text-xs text-muted-foreground">
      <span className="font-mono text-foreground [overflow-wrap:anywhere]">{excerpt.path}</span>
      {!excerpt.cited && <span>first changed file</span>}
    </figcaption>
    <ol className="font-mono text-xs leading-relaxed">
      {excerpt.lines.map((line, index) => <li key={index} data-kind={line.kind}
        className={cn("grid grid-cols-[2.5rem_1rem_minmax(0,1fr)] px-1 py-0.5", line.kind === "addition" ? "bg-success-soft" : line.kind === "deletion" ? "bg-destructive-soft" : "")}>
        <span className="select-none pr-2 text-right text-muted-foreground tabular-nums">{line.line ?? ""}</span>
        <span aria-hidden="true" className="select-none text-muted-foreground">{line.kind === "addition" ? "+" : line.kind === "deletion" ? "−" : " "}</span>
        <code className="whitespace-pre-wrap rounded-none bg-transparent p-0 font-mono text-xs text-foreground [overflow-wrap:anywhere]"><span className="sr-only">{line.kind === "addition" ? "Added: " : line.kind === "deletion" ? "Removed: " : ""}</span>{line.text}</code>
      </li>)}
    </ol>
    {excerpt.more > 0 && <p className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
      {excerpt.more} more changed line{excerpt.more === 1 ? "" : "s"}{changesHref === null ? "" : <> in <a href={changesHref} data-result-goto="changes" className="underline underline-offset-4">Changes</a></>}
    </p>}
  </figure>;
}

type Answer = "right" | "not-right";
type Answers = ReadonlyMap<string, Answer>;

/** The items a person checks, each with a stable id and its words. */
function checkItemsOf(panel: BrowserResultPanel | null) {
  const youCheck = panel?.youCheck ?? null;
  if (youCheck == null) return [];
  return youCheck.items.length > 0 ? youCheck.items : youCheck.lines.map((words, index) => ({ id: `line-${index}`, statement: "", words, note: null, excerpts: [], shots: [] }));
}
const wordsOf = (item: { statement: string; words: string }): string => item.statement === "" ? item.words : item.statement;

/** Bring the decision into view, its first act ready to press. */
function goToDecision() {
  const decision = document.getElementById("result-decision");
  if (decision === null) return;
  decision.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  decision.querySelector<HTMLElement>("[data-result-acts] :is(button, a)")?.focus({ preventScroll: true });
}

/** Bring an unanswered check into view, its Looks right ready to press. */
function goToCheck(id: string) {
  const item = document.querySelector<HTMLElement>(`[data-check-item="${CSS.escape(id)}"]`);
  if (item === null) return;
  item.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  item.querySelector<HTMLButtonElement>("[data-looks-right]")?.focus({ preventScroll: true });
}

/** "You check this one": each item with its evidence inline, then Looks right or Not right. An answer
 * counts at once (the Requirements row and the decision follow it); Accept and finish records them. */
function CheckItems({ panel, chatHref, answers, answer }: { panel: BrowserResultPanel; chatHref: string; answers: Answers; answer: (id: string, to: Answer | null) => void }) {
  const items = checkItemsOf(panel);
  const changesHref = panel.tabs.find(tab => tab.key === "changes")?.href ?? null;
  return <Card aria-labelledby="you-check-title" data-result-you-check={items.length} className="gap-0 p-0 phone:gap-0 phone:p-0">
    <h2 id="you-check-title" className="px-5 pb-1 pt-4 text-title phone:px-4">{items.length === 1 ? "You check this one" : `You check these ${items.length}`}</h2>
    <ul className="divide-y divide-border">
      {items.map(item => {
        const said = answers.get(item.id) ?? null;
        return <li key={item.id} data-check-item={item.id} data-looks-right={said === "right" ? "1" : undefined} data-not-right={said === "not-right" ? "1" : undefined} className="flex scroll-mt-4 flex-col gap-3 px-5 py-4 phone:px-4">
          <p className="max-w-[75ch] text-sm font-medium">{wordsOf(item)}</p>
          {item.note !== null && <p className="max-w-[75ch] text-body text-muted-foreground">The agent says: {item.note}</p>}
          {item.excerpts.map(one => <Excerpt key={one.path} excerpt={one} changesHref={changesHref} />)}
          {item.shots.length > 0 && (() => {
            const { pairs, rest } = pairBeforeAfterShots(item.shots.map(shot => ({
              ...shot,
              ...(panel.canRequest && shot.image !== undefined ? { commentPayload: JSON.stringify(shot.image) } : {}),
            })));
            return <>
              {pairs.map(pair => (
                <BeforeAfterProof
                  key={pair.key}
                  label={pair.label}
                  before={{
                    src: pair.before.src,
                    href: pair.before.href,
                    caption: pair.before.caption,
                    ...(pair.before.commentPayload === undefined ? {} : { commentPayload: pair.before.commentPayload }),
                  }}
                  after={{
                    src: pair.after.src,
                    href: pair.after.href,
                    caption: pair.after.caption,
                    ...(pair.after.commentPayload === undefined ? {} : { commentPayload: pair.after.commentPayload }),
                  }}
                />
              ))}
              {rest.length > 0 && <ul className="flex flex-wrap gap-2" aria-label="Screenshots">
                {rest.map(shot => <li key={shot.src}><a href={shot.href} className="block overflow-hidden rounded-md border border-border hover:border-muted-foreground" title={shot.caption}>
                  <img src={shot.src} alt={shot.caption} loading="lazy" className="h-24 w-auto max-w-[12rem] object-cover phone:h-20" />
                </a>{panel.canRequest && shot.image !== undefined && <Button variant="ghost" className="min-h-11" data-comment-image={JSON.stringify(shot.image)} data-image-caption={shot.caption}>Comment</Button>}</li>)}
              </ul>}
            </>;
          })()}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" aria-pressed={said === "right"} className="min-h-11 aria-pressed:bg-success-soft aria-pressed:text-success phone:flex-1" data-looks-right
              onClick={() => answer(item.id, said === "right" ? null : "right")}><Check />Looks right</Button>
            {panel.canRequest
              ? <Button variant="ghost" aria-pressed={said === "not-right"} className="min-h-11 aria-pressed:bg-attention-soft aria-pressed:text-foreground phone:flex-1" data-not-right
                  onClick={() => { const undo = said === "not-right"; answer(item.id, undo ? null : "not-right"); if (!undo) requestChange(wordsOf(item)); }}>Not right</Button>
              : <Button asChild variant="ghost" className="min-h-11 phone:flex-1"><a href={chatHref} data-not-right>Not right</a></Button>}
          </div>
        </li>;
      })}
    </ul>
  </Card>;
}

/** The decision, after the evidence: exactly one ink act, the one that resolves the result (result-acts.ts),
 * never a link elsewhere, and at most one outline act beside it, in one row with an 8px gap. A result that
 * can't be accepted says why in one line first. Under them, what accepting does. Accept and finish is one
 * request: the acceptance a person owes (their own checks, or a reason) and the completion together. On a
 * phone it docks at the bottom, compact: the ink act and More, which opens the rest. */
function Decision({ selected, csrf, acts: chosen, decision, firstUnanswered, statusSlot = null }: { selected: Selected; csrf: string; acts: ResultActs; decision: Selected["decision"]; firstUnanswered: string | null;
  /** On a task page, the Ready status box's act slot (ResultStatusAct): the status's one act goes there. */
  statusSlot?: HTMLElement | null }) {
  const { next } = selected;
  const [more, setMore] = useState(false);
  const complete = selected.complete;
  const need = selected.panel?.need ?? null;
  const youCheck = selected.panel?.youCheck ?? null;
  // Nothing here can finish it: the acceptance alone, as the Needs you act (or the person's own checks) has it.
  const accept = complete === null ? need?.accept ?? (youCheck?.accept == null ? null : { ...youCheck.accept, note: null }) : null;
  const shown = [chosen.primary, chosen.secondary].filter((one): one is ResultActKind => one !== null);
  const why = shown.includes("accept") ? decision?.why ?? null : null;
  // The words over the reason field an acceptance asks for, when it does.
  const reason = !shown.includes("accept") ? null : complete !== null ? complete.accept?.note ?? null : accept?.note ?? null;
  // "Accepting needs a reason" labels the reason field when that field is here; it isn't said twice.
  const reasonHere = reason !== null || shown.includes("accept-anyway");
  const line = chosen.line === ACCEPT_NEEDS_REASON && reasonHere ? null : chosen.line ?? why;
  // The status box's one act (a task page's Ready row). Mark complete is this result's own Accept form, moved up, only
  // when that path already completes it with nothing owed: every requirement met, checks passed, no acceptance or reason
  // to record. Otherwise, while Accept waits in outline (a check of yours unanswered, checks not run), Review and accept
  // takes the person to their check, or to the decision; it never posts. Anything else keeps its ink act down here.
  const markComplete = statusSlot !== null && chosen.primary === "accept" && reason === null && decision?.ready === true && complete !== null && complete.accept == null;
  // An acceptance owed (your checks answered, or a reason) with checks passed: the same form moves up as Accept and
  // finish, one request recording the acceptance (accept=1, and its required reason field when one is owed) and the completion.
  const acceptAndFinish = statusSlot !== null && chosen.primary === "accept" && decision?.ready === true && complete !== null && complete.accept != null;
  const reviewFirst = statusSlot !== null && chosen.primary === null && chosen.secondary === "accept";
  const statusAct: ReactNode = markComplete ? act("accept", true, "Mark complete")
    : acceptAndFinish ? act("accept", true, "Accept and finish")
    : reviewFirst ? <KLinkButton variant="primary" label="Review and accept" href={firstUnanswered !== null ? "#you-check-title" : "#result-decision"} data-review-and-accept=""
        onClick={(event: MouseEvent<HTMLAnchorElement>) => { event.preventDefault(); if (firstUnanswered !== null) goToCheck(firstUnanswered); else goToDecision(); }} />
    : null;
  // Moved up, it isn't here twice.
  const acts: ResultActs = markComplete || acceptAndFinish ? { ...chosen, primary: null } : chosen;
  function act(kind: ResultActKind, ink: boolean, label?: string): ReactNode {
    const variant = ink ? "attention" as const : "outline" as const;
    const mark = { "data-act": kind, ...(ink ? { "data-ink-act": kind, "data-primary-action": "" } : {}) };
    switch (kind) {
      case "retry":
        return selected.failure?.retry == null ? null : <RetryForm key={kind} action={selected.failure.retry.action} csrf={csrf} note={selected.failure.retry.note} pins={selected.failure.retry.pins} variant={variant === "attention" ? "attention" : "default"} />;
      case "retry-review":
        if (selected.retryReview == null) return null;
        return <PostForm key={kind} action={selected.retryReview.action} className="phone:w-full">
          <input type="hidden" name="run" value={String(selected.retryReview.run)} />
          {selected.retryReview.returnTo !== undefined && <input type="hidden" name="return" value={selected.retryReview.returnTo} />}
          <KButton type="submit" variant={ink ? "primary" : "outline"} label={selected.retryReview.label} {...mark} />
        </PostForm>;
      case "accept": {
        if (decision === null) return null;
        const form = complete ?? accept;
        if (form === null) return null;
        // An acceptance that takes a reason: its field sits directly above the act, under its own words.
        return <PostForm key={kind} action={form.action} className={cn(reason === null ? "flex flex-wrap items-center gap-2 phone:w-full" : "flex w-full max-w-sm flex-col items-start gap-2 phone:max-w-none")} {...(reason === null ? {} : { "data-accept-with-reason": "" })}>
          <input type="hidden" name="run" value={String(form.run)} />
          {complete !== null ? <>
            <input type="hidden" name="receipt" value={complete.receipt} />
            {complete.accept != null && <input type="hidden" name="accept" value="1" />}
            {complete.returnTo !== undefined && <input type="hidden" name="return" value={complete.returnTo} />}
          </> : accept !== null && <input type="hidden" name="return" value={accept.returnTo} />}
          {reason !== null && <>
            <label htmlFor="accept-reason" className="k-label" data-accept-needs-reason>{ACCEPT_NEEDS_REASON}</label>
            <KInput id="accept-reason" type="text" name="note" maxLength={500} required placeholder={reason} />
          </>}
          <KButton type="submit" variant={ink ? "primary" : "outline"} label={label ?? decision.label} {...mark} data-accept-result="" />
        </PostForm>;
      }
      case "accept-anyway": {
        // A failed task's result: accepted only on purpose, so the reason field is required and sits right above it.
        const anyway = selected.failure?.acceptAnyway ?? null;
        if (anyway == null) return null;
        return <PostForm key={kind} action={anyway.action} className="flex w-full max-w-sm flex-col items-start gap-2 phone:max-w-none" data-accept-with-reason data-accept-anyway>
          <input type="hidden" name="run" value={String(anyway.run)} />
          <input type="hidden" name="return" value={anyway.returnTo} />
          <label htmlFor="accept-reason" className="k-label" data-accept-needs-reason>{ACCEPT_NEEDS_REASON}</label>
          <KInput id="accept-reason" type="text" name="note" maxLength={500} required placeholder="Why is this safe to accept?" />
          <KButton type="submit" variant="outline" label="Accept anyway" {...mark} data-accept-result="" />
        </PostForm>;
      }
      case "next-check":
        return firstUnanswered === null ? null
          : <KButton key={kind} variant={ink ? "primary" : "outline"} label="Go to your check" {...mark} onClick={() => goToCheck(firstUnanswered)} />;
      case "checks-running":
        return <KButton key={kind} variant="outline" label="Checks running" disabled aria-disabled="true" {...mark} />;
      case "run-checks":
        if (selected.runChecks === null) return null;
        return <PostForm key={kind} action={selected.runChecks.action} className="phone:w-full">
          <input type="hidden" name="level" value={selected.runChecks.level} />
          <input type="hidden" name="return" value={selected.runChecks.returnTo} />
          <KButton type="submit" variant={ink ? "primary" : "outline"} label="Run checks" {...mark} />
        </PostForm>;
      case "request-changes":
        return <KLinkButton key={kind} variant={ink ? "primary" : "outline"} label="Send back" href="#request-changes" {...mark} />;
      case "rebuild":
        return need?.rebuild == null ? null : <RebuildForm key={kind} action={need.rebuild.action} label={need.label} className="min-h-11" />;
      case "recheck-stopped":
        return need?.confirm == null ? null : <RecheckStoppedForm key={kind} form={need.confirm} label={need.label} />;
      case "revise":
      case "draft-repair":
        return next === null ? null : <ResultNextControl key={kind} control={next.control} className="so-result-next phone:w-full" />;
    }
  }
  const lifted = statusSlot !== null && statusAct !== null ? createPortal(statusAct, statusSlot) : null;
  if (acts.primary === null && acts.secondary === null && next === null && selected.failure == null) return lifted;
  const here = [acts.primary, acts.secondary].filter((one): one is ResultActKind => one !== null);
  const effect = decision !== null && here.includes("accept") ? decision.effect : null;
  // On a phone the dock shows one row, the ink act and More; More opens the line, the outline act and what accepting does.
  const tucked = acts.primary !== null ? acts.secondary : null;
  const hasMore = tucked !== null || line !== null || next !== null || effect !== null;
  const rest = more ? "" : "phone:hidden";
  // The decision is the result's approval box (src/design/KIT.md slots): waiting on you while Accept is its act.
  return <>{lifted}<section id="result-decision" data-result-decision={acts.primary ?? "none"} aria-label="Decision" data-dock={more ? "open" : "compact"}
    className={cn("k-slots so-result-decision", acts.primary === "accept" && "wait")}>
    {line !== null && <p className={cn("flex max-w-[75ch] gap-2 text-body", rest)} data-decision-why {...(acts.line === null ? {} : { "data-cant-accept": "" })}>
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />{line}</p>}
    {selected.failure != null && selected.failure.retry === null && <p className="max-w-[75ch] text-body" data-failure-suggestion>
      <span className="font-semibold">What to change.</span> <span className="text-muted-foreground">{selected.failure.suggestion}</span></p>}
    {/* What comes next (notes ready, CI failing, no build): one line, whatever the acts. */}
    {next !== null && <p className={cn("max-w-[75ch] text-body", rest)} data-next-action={next.kind}>
      <span className="font-semibold">{next.title}.</span> <span className="text-muted-foreground">{next.detail}</span></p>}
    {here.length > 0 && <div className={cn("flex flex-wrap items-center gap-2 phone:flex-nowrap phone:items-stretch", reason !== null && "flex-col items-start gap-3 phone:flex-row phone:items-stretch phone:gap-2", more && "phone:flex-wrap")} data-result-acts>
      <div className="contents phone:flex phone:min-w-0 phone:flex-1 phone:flex-col">{acts.primary !== null ? act(acts.primary, true) : acts.secondary !== null && act(acts.secondary, false)}</div>
      {tucked !== null && <div className={cn("contents phone:order-last phone:basis-full phone:flex-col", more ? "phone:flex" : "phone:hidden")}>{act(tucked, false)}</div>}
      {hasMore && <KButton variant="ghost" className="k-phone-only" aria-expanded={more} label={more ? "Less" : "More"} data-dock-more="" onClick={() => setMore(open => !open)} />}
    </div>}
    {effect !== null && <p className={cn("k-slot-terms", rest)} data-decision-effect>{effect}</p>}
  </section></>;
}

/** Summary / Changes / Checks. The tab links keep the page script's
 * attributes, so it switches views in place and remembers the choice. */
function Panel({ panel, runId, children }: { panel: BrowserResultPanel; runId: number; children?: ReactNode }) {
  return <div id="result" {...panel.attributes} className="flex scroll-mt-4 flex-col gap-4">
    <FamilyHistory history={panel.history} />
    <div className="so-result-panel">
      <nav role="tablist" aria-label="Result views" className="k-tabs">
        {panel.tabs.map(tab => <a key={tab.key} role="tab" href={tab.href} data-result-tab={tab.key} aria-selected={tab.active ? "true" : "false"} {...(tab.active ? {} : { tabIndex: -1 })}>
          {tab.label}{tab.count !== "" && <span className="k-count">{tab.count}</span>}
        </a>)}
      </nav>
      {panel.tabs.map(one => <div key={one.key} role="tabpanel" data-result-view={one.key} hidden={!one.active} className="so-result-body">
        {one.key === "summary" ? <SummaryView summary={panel.summary} />
          : one.key === "changes" ? <ChangesView changes={panel.changes} />
          : <ChecksView checks={panel.checks} runId={runId} />}
      </div>)}
    </div>
    {children}
    {/* With nothing saved yet, the form waits hidden until Request changes
        (or a line note) opens it; the page script opens it in place. */}
    {panel.request !== null && <section id="request-changes" aria-label="Send back" className={cn("result-request so-result-request-box", panel.requestQuiet && "is-quiet")}>
      <RequestChangesSection request={panel.request} className="so-result-request" />
    </section>}
  </div>;
}

type Efficiency = NonNullable<Selected["efficiency"]>;
const KIND_WORD: Record<string, string> = { edit: "edits", command: "commands", read: "reads", search: "searches", lookup: "web lookups", plan: "plans", delegate: "delegations", tool: "other tools" };
/** "38 s", "14 min", "1 h 12 min". */
export function durationWords(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;
}
/** "41k", "1.9M": token counts a person can read at a glance. */
export function tokenWords(count: number): string {
  return count >= 1_000_000 ? `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M` : count >= 1_000 ? `${Math.round(count / 1_000)}k` : String(count);
}
const DASH = "—";
/** The one line: time, turns, tokens in (and from cache), out, steps. Unknown reads as a dash, never zero. */
type RunNetwork = NonNullable<Selected["network"]>;

/** The run's network in one line: what it could reach, and what its proxy refused. */
export function networkLine(one: RunNetwork): string {
  if (one.mode === "open") return "Open: it could reach any host";
  if (one.via === true) return "Through its own research proxy only";
  const counts = one.counts;
  if (counts === undefined) return `Approved hosts only (${one.hosts ?? 0})`;
  const refusedHosts = counts.hosts.filter(host => host.refused > 0).map(host => host.host);
  return `${counts.connections} connection${counts.connections === 1 ? "" : "s"} to approved hosts`
    + (counts.refused === 0 ? "; nothing refused" : `; refused ${refusedHosts.slice(0, 3).join(", ")}${refusedHosts.length > 3 ? ` and ${refusedHosts.length - 3} more` : ""}`);
}

function NetworkBody({ one }: { one: RunNetwork }) {
  const counts = one.counts;
  return <div className="flex flex-col gap-2 text-body">
    {counts !== undefined && counts.hosts.length > 0 && <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
      {counts.hosts.map(host => <div key={host.host} className="contents"><dt className="min-w-0 font-mono text-caption [overflow-wrap:anywhere]">{host.host}</dt>
        <dd className="text-right tabular-nums text-muted-foreground">{host.refused > 0 ? `refused ×${host.refused}` : `${host.connections}`}</dd></div>)}
    </dl>}
    {counts !== undefined && counts.otherHosts > 0 && <p className="text-muted-foreground">And {counts.otherHosts} more connection{counts.otherHosts === 1 ? "" : "s"} to other hosts.</p>}
    {counts !== undefined && counts.refused > 0 && <p className="text-muted-foreground">An approver adds a host in the project's network settings (<span className="font-mono">toolroll project network --allow</span>); new scopes get it.</p>}
    <p className="text-caption text-muted-foreground">Counted by the build's own proxy: a connection its sandbox refused outright isn't counted.{one.loopback === "proxy-only" ? " Local services on this machine were out of reach." : ""}</p>
  </div>;
}

export function efficiencyLine(one: Efficiency): string {
  const time = one.time.agentMs === null ? DASH : durationWords(one.time.agentMs);
  const tokensIn = one.usage.in === null ? `${DASH} tokens in` : `${tokenWords(one.usage.in)} tokens in${one.usage.cacheShare === null ? "" : `, ${Math.round(one.usage.cacheShare * 100)}% from cache`}`;
  return [time, one.turns === null ? null : `${one.turns} turn${one.turns === 1 ? "" : "s"}`, tokensIn,
    `${one.usage.out === null ? DASH : tokenWords(one.usage.out)} out`, one.steps.total === null ? null : `${one.steps.total} step${one.steps.total === 1 ? "" : "s"}`]
    .filter((part): part is string => part !== null).join(" · ");
}

/** Any number How it ran shows: time (waiting or the agent's), turns, tokens, cache, steps. */
const efficiencyMeasured = (one: Efficiency): boolean =>
  [one.time.waitMs, one.time.agentMs, one.turns, one.usage.in, one.usage.out, one.usage.cacheRead, one.usage.cacheWrite, one.steps.total].some(value => value !== null);
/** Whether How it ran has anything to say: a number it shows, or why its steps can't be shown (a step record that
 * couldn't be read, or one that expired). Only a run that kept nothing at all ("absent") and measured nothing is left out. */
export function efficiencyRecorded(one: Efficiency): boolean {
  return efficiencyMeasured(one) || one.steps.state !== "absent";
}

/** How it ran (docs/plans/run-efficiency.md): where the time went, what the agent did, what it repeated — only what was
 * recorded, each block saying when its source can't say more. */
function EfficiencyBody({ one }: { one: Efficiency }) {
  const kinds = Object.entries(one.steps.byKind).filter(([, count]) => (count ?? 0) > 0).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  return <div className="flex flex-col gap-3 text-body" data-run-efficiency={one.steps.state}>
    <div>
      <h3 className="text-caption font-medium text-muted-foreground">Time</h3>
      <p>Waiting to start {one.time.waitMs === null ? DASH : durationWords(one.time.waitMs)} · The agent {one.time.agentMs === null ? DASH : durationWords(one.time.agentMs)}</p>
      <p className="text-caption text-muted-foreground">Checks aren't timed separately; they're inside the agent's time.</p>
    </div>
    <div>
      <h3 className="text-caption font-medium text-muted-foreground">Tokens</h3>
      <p>{one.usage.in === null ? DASH : tokenWords(one.usage.in)} in{one.usage.cacheRead === null ? "" : ` · ${tokenWords(one.usage.cacheRead)} read from cache`}{one.usage.cacheWrite === null ? "" : ` · ${tokenWords(one.usage.cacheWrite)} written to it`} · {one.usage.out === null ? DASH : tokenWords(one.usage.out)} out</p>
      <p className="text-caption text-muted-foreground">As {one.usage.provider}{one.usage.model === null ? "" : ` · ${one.usage.model}`} reported them{one.usage.cacheShare === null ? "; it didn't report its cache" : ""}.</p>
    </div>
    <div>
      <h3 className="text-caption font-medium text-muted-foreground">Steps</h3>
      {one.steps.total === null ? <p className="text-muted-foreground" data-run-efficiency-steps={one.steps.state}>{one.steps.reason}</p> : <>
        <p>{one.steps.total} step{one.steps.total === 1 ? "" : "s"}{kinds.length === 0 ? "" : `: ${kinds.map(([kind, count]) => `${count} ${KIND_WORD[kind] ?? kind}`).join(", ")}`}{(one.steps.failed ?? 0) > 0 ? ` · ${one.steps.failed} failed` : ""}</p>
        {one.steps.longest.length > 0 && <p className="text-muted-foreground">Longest: {one.steps.longest.map(step => `${KIND_WORD[step.kind]?.replace(/s$/, "") ?? step.kind} ${durationWords(step.ms)}`).join(" · ")}{(one.steps.unknownDuration ?? 0) > 0 ? ` · ${one.steps.unknownDuration} without a measured time` : ""}</p>}
        {one.steps.reason !== null && <p className="text-caption text-muted-foreground">{one.steps.reason}</p>}
      </>}
    </div>
    {one.steps.total !== null && <div>
      <h3 className="text-caption font-medium text-muted-foreground">Repeated activity</h3>
      {one.steps.repeats === null ? <p className="text-muted-foreground">{one.steps.repeatsReason}</p>
        : one.steps.repeats.length === 0 ? <p className="text-muted-foreground">No step ran three times or more with the same input.</p>
        : <ul className="flex flex-col gap-0.5" data-run-repeats={one.steps.repeats.length}>{one.steps.repeats.map((group, index) => <li key={index}>The same {KIND_WORD[group.kind]?.replace(/s$/, "") ?? group.kind} step {group.count} times</li>)}</ul>}
      {one.steps.repeats !== null && one.steps.repeatsReason !== null && <p className="text-caption text-muted-foreground">{one.steps.repeatsReason}</p>}
    </div>}
  </div>;
}

/** Secondary detail, one tap away: the scope, the notes, the recorded reasons, what was shortened,
 * review history, and the raw run record (what /r/<id> used to open on its own). */
function Details({ selected }: { selected: Selected }) {
  const learning = selected.panel?.learning ?? null;
  const panel = selected.panel;
  const why = panel?.status == null ? [] : statusWhyLines(panel.status);
  const record = selected.record;
  const rows: { id: string; title: string; hint: ReactNode; count?: number; body: ReactNode }[] = [
    { id: "intent", title: "Approved plan", hint: selected.intent === null ? null
      : <>{selected.intent.approval}{selected.intent.approvedAt != null && <> · <time dateTime={selected.intent.approvedAt} title={whenTitle(selected.intent.approvedAt)}>{threadWhen(selected.intent.approvedAt)}</time></>}</>,
      body: selected.intent === null ? <p className="text-sm text-muted-foreground">No plan was filed for this task, so there is no approved goal or boundary to review.</p> : <ResultIntentBody intent={selected.intent} className="so-result-intent" /> },
    ...(selected.notes.length === 0 ? [] : [{ id: "notes", title: "Notes", hint: null, count: selected.notes.length,
      body: <ul className="flex flex-col gap-2 text-sm">{selected.notes.map((one, index) => <li key={index}><span className="text-muted-foreground">{one.author} · {shortWhen(one.at)}</span> {one.note}</li>)}</ul> }]),
    ...(why.length === 0 ? [] : [{ id: "why", title: "Recorded reasons", hint: null, count: why.length,
      body: <div className="flex flex-col gap-1 text-body text-muted-foreground" data-status-why>{why.map(one => <p key={one} className="[overflow-wrap:anywhere]">{one}</p>)}</div> }]),
    ...(panel === null || panel.limits.length === 0 ? [] : [{ id: "limits", title: "What was shortened", hint: null, count: panel.limits.length,
      body: <ul className="flex flex-col gap-1 text-body text-muted-foreground">{panel.limits.map(one => <li key={one}>{one}</li>)}</ul> }]),
    ...(panel?.reviewHistory == null ? [] : [{ id: "review-history", title: "Review history", hint: null,
      body: <p className="text-body text-muted-foreground">{panel.reviewHistory}</p> }]),
    ...(selected.efficiency == null || !efficiencyRecorded(selected.efficiency) ? [] : [{ id: "how-it-ran", title: "How it ran", hint: efficiencyMeasured(selected.efficiency) ? efficiencyLine(selected.efficiency) : selected.efficiency.steps.reason, body: <EfficiencyBody one={selected.efficiency} /> }]),
    ...(selected.network == null ? [] : [{ id: "network", title: "Network", hint: networkLine(selected.network), body: <NetworkBody one={selected.network} /> }]),
    ...(selected.timing == null || selected.timing.length === 0 ? [] : [{ id: "timing", title: "Where the time went", hint: selected.timing.map(one => `${one.title} ${one.total}`).join(" · "), body: <TimingBody groups={selected.timing} /> }]),
    ...(record === null ? [] : [{ id: "run-record", title: "Run record", hint: `Build #${record.build}`,
      body: <div className="flex flex-col gap-3 text-body">
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {record.facts.map(one => <div key={one.label} className="contents"><dt className="text-muted-foreground">{one.label}</dt><dd className="min-w-0 [overflow-wrap:anywhere]">{one.value}</dd></div>)}
        </dl>
        <p className="flex flex-wrap gap-x-4 gap-y-1">
          {selected.checks?.logHref != null && <a href={selected.checks.logHref} className={META_LINK}>Check output</a>}
          <a href={record.href} className={META_LINK}>Full run record</a>
        </p>
      </div> }]),
  ];
  return <Card aria-label="Result record" className="gap-0 divide-y divide-border overflow-hidden p-0 phone:p-0">
    {learning !== null && <div data-cockpit-section="learning"><LearningSection learning={learning} className="so-result-learning" /></div>}
    {rows.map(row => <details key={row.id} id={row.id} className="group scroll-mt-4" data-cockpit-section={row.id}>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-5 py-3.5 hover:bg-accent/50 phone:min-h-12 phone:px-4 [&::-webkit-details-marker]:hidden">
        <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        <h2 className="shrink-0 text-title leading-normal">{row.title}</h2>
        {row.count !== undefined && <Badge>{row.count}</Badge>}
        {row.hint != null && <span className="min-w-0 truncate text-body text-muted-foreground">{row.hint}</span>}
      </summary>
      <div className="px-5 pb-5 pt-1 phone:px-4">{row.body}</div>
    </details>)}
  </Card>;
}

/** A meta link: underlined quietly, and a 44px target on a phone without growing the line. */
const META_LINK = "font-medium text-foreground/80 underline decoration-border underline-offset-4 hover:decoration-muted-foreground phone:inline-flex phone:min-h-11 phone:items-center";

/** Build #: open the run record under Details and bring it into view. */
function openRecord(event: MouseEvent<HTMLAnchorElement>) {
  const record = document.getElementById("run-record");
  if (!(record instanceof HTMLDetailsElement)) return;
  event.preventDefault();
  record.open = true;
  record.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  history.replaceState(history.state, "", "#run-record");
}

/** The acts a task page's own header already offers for its current result (one mounted form each, never two). */
const HEADER_OWNED: ReadonlySet<ResultActKind> = new Set(["retry", "rebuild", "recheck-stopped"]);

/** One result: the status, the evidence, the person's own checks, then the decision. The answers to
 * "You check this one" live here, so the Requirements row and the decision follow each one at once. On a task page's
 * Result tab (`inTask`) the task's header already says the current result's status and holds its Retry, Build again and
 * Check again: those aren't repeated here. */
export function SelectedResult({ selected, csrf, inTask }: { selected: Selected; csrf: string; inTask?: { current: boolean } }) {
  const [answers, setAnswers] = useState<Answers>(new Map());
  const answer = (id: string, to: Answer | null) => setAnswers(previous => { const next = new Map(previous); if (to === null) next.delete(id); else next.set(id, to); return next; });
  const items = checkItemsOf(selected.panel);
  const unanswered = items.filter(item => !answers.has(item.id));
  const notRight = items.filter(item => answers.get(item.id) === "not-right");
  const words = { unanswered: unanswered.map(wordsOf), notRight: notRight.map(wordsOf) };
  const decision = selected.decision === null ? null : { ...selected.decision, ...acceptWithChecksOf(selected.decision.base ?? selected.decision, words) };
  const chosen = selected.actFacts === undefined ? selected.acts
    : resultActsOf({ ...selected.actFacts, ...(selected.actFacts.accept === null ? {} : { accept: { ready: decision?.ready ?? false } }), unanswered: unanswered.length, notRight: notRight.length });
  const owned = (kind: ResultActKind | null): ResultActKind | null => inTask?.current === true && kind !== null && HEADER_OWNED.has(kind) ? null : kind;
  const acts = inTask?.current === true ? { ...chosen, primary: owned(chosen.primary), secondary: owned(chosen.secondary) } : chosen;
  const checks = selected.panel?.youCheck != null ? <CheckItems panel={selected.panel} chatHref={selected.chatHref} answers={answers} answer={answer} /> : null;
  // A task page's Ready status box takes the status's one act (task-view.tsx ResultStatusAct); only for the current result.
  const slot = useContext(ResultStatusAct);
  const decide = <Decision selected={selected} csrf={csrf} acts={acts} decision={decision} firstUnanswered={unanswered[0]?.id ?? null} statusSlot={inTask?.current === true ? slot : null} />;
  // Leading a task page, the result's own warnings read in its status box, above the act that completes it.
  const warnings = useContext(ResultStatusWarnings);
  // What the agent says about its own work, and what a person said (one-workspace S5): after the outcome and caveats,
  // before the evidence and the act, so what it left undone and its risks are read before anyone accepts.
  const card = <><StatusCard selected={selected} acts={acts} answers={answers} bare={inTask?.current === true} />
    <AgentReport report={selected.agentReport} said={selected.youSaid} selfCheck={selected.selfCheck} /></>;
  return <>
    {inTask?.current === true && warnings !== null ? createPortal(card, warnings) : card}
    {/* The decision comes after the evidence. The phone's dock sticks only within the person's checks and the
        decision itself, so it can never rise over the status or the Summary facts above them. */}
    {selected.panel !== null ? <Panel panel={selected.panel} runId={selected.build ?? 0}><div className="flex flex-col gap-4">{checks}{decide}</div></Panel> : <div className="flex flex-col gap-4">{checks}{decide}</div>}
    <Details selected={selected} />
  </>;
}

export function ResultView({ view, csrf }: { view: BrowserResultView; csrf: string }) {
  const selected = view.selected;
  return <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
    <header className="flex flex-col gap-3 pb-1">
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="text-display tracking-tight phone:text-[22px]">{selected?.title ?? "Results"}</h1>
          {selected !== null && <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-muted-foreground phone:gap-y-0" data-result-meta>
            {selected.project !== null && <><span className="font-medium text-foreground/80">{selected.project}</span><span aria-hidden="true">·</span></>}
            {selected.record !== null && <><a href="#run-record" onClick={openRecord} className={META_LINK}>Build #{selected.record.build}</a><span aria-hidden="true">·</span></>}
            <a href={selected.taskHref} className={META_LINK}>Open task</a>
            <span aria-hidden="true">·</span>
            <a href={selected.chatHref} className={META_LINK}>Discuss</a>
          </p>}
        </div>
        {selected !== null && <ResultsMenu view={view} />}
      </div>
      {view.missing !== null && <p role="status" className="rounded-md bg-muted px-3 py-2 text-body text-foreground">{view.missing}{selected !== null ? " Showing the newest result instead." : ""}</p>}
      {view.beyond && <p className="text-body text-muted-foreground">This result is older than the list in Results.</p>}
    </header>

    {selected === null
      ? view.results.length === 0
        ? <Card className="items-start py-10"><p className="text-base text-muted-foreground">Nothing to review yet.</p><Button asChild variant="outline"><a href="/">Open Work</a></Button></Card>
        : <Card aria-label="Results" className="gap-0 overflow-hidden p-0 phone:p-0">
            <ul className="divide-y divide-border">{view.results.map(row => <li key={row.href} className="flex items-start gap-3 px-5 py-3 phone:px-4">
              <span aria-hidden="true" className={cn("mt-2 size-2 shrink-0 rounded-full", row.status === null ? "bg-muted-foreground" : DOT[toneOf(row.status.tone)])} />
              <div className="min-w-0 flex-1">
                <a href={row.href} className={cn("block truncate hover:underline hover:underline-offset-4", row.needsYou ? "font-semibold" : "font-medium")}>{row.title}</a>
                <p className="truncate text-body text-muted-foreground">{[row.status?.label, ...row.notes, shortWhen(row.at)].filter(Boolean).join(" · ")}</p>
              </div>
            </li>)}</ul>
          </Card>
      : <SelectedResult key={`${selected.taskId}:${selected.build ?? ""}`} selected={selected} csrf={csrf} />}
  </div>;
}

/** Where the time went (latency-timeline.ts): each kept timeline's milestones, offset from its start. */
function TimingBody({ groups }: { groups: NonNullable<Selected["timing"]> }) {
  return <div className="flex flex-col gap-4 text-body" data-timing>
    {groups.map((group, index) => <section key={index} className="flex flex-col gap-1.5">
      <h3 className="text-sm font-medium">{group.title} <span className="text-muted-foreground">· {group.total}</span></h3>
      <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
        {group.rows.map((row, at) => <div key={at} className="contents"><dt className="font-mono text-muted-foreground tabular-nums">{row.at}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">{row.label}{row.detail !== null && <span className="text-muted-foreground"> · {row.detail}</span>}</dd></div>)}
      </dl>
    </section>)}
  </div>;
}
