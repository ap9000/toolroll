/**
 * Work ("/"): one waiting item at a time in priority order. Selecting a desktop row or snapping to a phone
 * slide mounts just that task's controls. Other tasks keep their desktop panel, drawer or direct phone link.
 *
 * The panel reads the selected task through the task's own page (`/t/:id` as data, a prefetch read: never minted), so
 * that page's own admission decides what this person may see, never Work's list. It leads with the state, the outcome,
 * the caveat and the one act. Acts in the panel keep the approval rules (plan criteria 1-6): the terms on screen are
 * pinned, read again before the press and compared (anything moved posts nothing and says so), the post carries exactly
 * those terms, and a press whose selection moved on reports against its own task. Only a sensitive document asks for a password.
 */
import { FileOverlap } from "./file-overlap.js";
import { ResultProof } from "../result-proof.js";
import { useQuestionKeys } from "../question-keys.js";
import { createContext, Fragment, memo, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { BrowserHomeAsk, BrowserHomeRow, BrowserTaskRow, BrowserTaskView, BrowserWorkspace, BrowserWorkView } from "../../browser-workspace.js";
import { statusStateOf } from "../../design/kit.js";
import { showListBadgeFor, updateWebAppBadge, useNotificationPreferences } from "../notifications.js";
import { KButton, KChip, KField, KFilter, KOverlay, KTextarea, KCount, KDisclose, KEmpty, KGroup, KLinkButton, KLinkSeg, KNotice, KPageHeader, KRadios, KRow, RowStatusGlyph, pressedByPerson, useKMenu } from "../ui/kit/index.js";
import { FormToken, PostForm } from "../ui/index.js";
import { WORKSPACE_NUDGE } from "../live-task.js";
import { matchesTeamFilter, presenceSummary, useWorkspacePresence, type TeamFilter } from "../presence.js";
import { applyBatch, type BatchItem } from "../work-batch.js";
import { keyed } from "../mutation-key.js";
import { ACT_TIMEOUT_MS, mintedNonce, mintRead, postInPlace, REDRAW_HOLD_MS, selectionRead, sentence, snapshotOf, taskViewOf } from "../act.js";
import type { DirectChatsList } from "../../contracts/engine-api.js";
import type { DecideDeckActApi } from "./decide-deck.js";
import type { MoveTaskRef } from "./move-to-roadmap-dialog.js";
import { answerOf, CardFacts, cardIdentity, CardPictures, CardTitle, factsOf, kindOf, WorkCards, type Item } from "./work-cards.js";
import { VOCABULARY } from "../../design/vocabulary.js";
import { HomeComposer } from "./home-composer.js";
import { HomeApproval, SELECTION_SETTLE_MS } from "./home-approval.js";
import { draftSession } from "../workspace-client.js";
import { AgentReport } from "./agent-report.js";
import type { ForYou as ForYouSlot } from "./for-you.js";
import { ShellOverlay, useNeeds } from "../shell.js";
import { RestoreAct, TaskBoard, ToolsMenu, usageSummary } from "./tasks-view.js";
import { LinkedWords, TaskVitals, WithCode } from "./task-facts.js";
import { keepNeedsOrder, NeedsOrderSelect, ORDER_WORDS, withNeedsOrder, workNeedGroups, type NeedsOrder } from "../needs-order.js";
import { HydrationMark, ON_SERVER, renderMatches, searchOf, useBrowserState, usePagePath } from "../render-env.js";

const snoozeKey = (item: Item) => JSON.stringify([cardIdentity(item), item.title, item.chip, item.detail, item.home?.line, item.home?.plan, item.task?.status]);
const batchEligible = (row: BrowserTaskRow | null | undefined) =>
  row?.tidy?.label === "Archive" && row.need?.ask && !row.need.blocker && !row.problem && row.movable;
const nudge = () => window.dispatchEvent(new CustomEvent(WORKSPACE_NUDGE));
const matches = (query: string): boolean => renderMatches(query);
/** One column: a row is a link to the task's own page. */
const WORK_ONE_COLUMN = "(max-width: 900px)";
/** The panel opens as a drawer over the list. */
const WORK_DRAWER = "(max-width: 1149px)";

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => matches(query));
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const list = window.matchMedia(query);
    const sync = () => setOn(list.matches);
    sync();
    list.addEventListener?.("change", sync);
    return () => list.removeEventListener?.("change", sync);
  }, [query]);
  return on;
}

/** The role check can return a refusal page before an in-place action sends its JSON reply. */
async function refusalWords(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim();
    if (text.startsWith("{")) {
      const data = JSON.parse(text) as { words?: unknown; message?: unknown };
      return [data.words, data.message].find((value): value is string => typeof value === "string" && value.trim() !== "")?.trim();
    }
    const doc = new DOMParser().parseFromString(text, "text/html");
    return doc.querySelector(".k-refusal .k-notice[role=alert], .problem, .k-out-sub")?.textContent?.trim();
  } catch { return undefined; }
}

/** Parse the numeric notification id from a `harness-problem:<id>` row id, or null. */
function harnessProblemIdOf(rowId: string): number | null {
  const m = /^harness-problem:([1-9][0-9]*)$/.exec(rowId);
  return m === null ? null : Number(m[1]);
}

/** One-click Dismiss button for an agent-reported harness problem (rm-157 B3). */
// Reports being dismissed right now, shared by the row and the open panel so one press can't send twice.
const dismissing = new Set<number>();

function DismissHarnessProblemButton({
  problemId,
  rowId,
  variant = "tinted",
  sm = true,
  onDone,
  onError,
}: {
  problemId: number;
  rowId: string;
  variant?: "primary" | "tinted" | "ghost";
  sm?: boolean;
  onDone: (id: string, words: string) => void;
  onError: (msg: string) => void;
}) {
  const csrf = useContext(FormToken);
  const [busy, setBusy] = useState(false);
  const dismiss = async () => {
    if (busy || dismissing.has(problemId)) return;
    dismissing.add(problemId);
    setBusy(true);
    onError("");
    try {
      const response = await fetch(`/harness-problems/${problemId}/dismiss`, {
        method: "POST",
        credentials: "same-origin",
        redirect: "manual",
        headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }),
        body: new URLSearchParams({ csrf }),
        signal: AbortSignal.timeout(ACT_TIMEOUT_MS),
      });
      if (response.ok) {
        onDone(rowId, "Dismissed.");
        return;
      }
      onError(await refusalWords(response) || "Couldn’t dismiss this report. Try again.");
    } catch {
      onError("Couldn’t reach Toolroll. Try again.");
    } finally {
      dismissing.delete(problemId);
      setBusy(false);
    }
  };
  return (
    <KButton
      sm={sm}
      variant={variant}
      label="Dismiss"
      busy={busy ? "Dismissing…" : false}
      data-dismiss-harness-problem={String(problemId)}
      onClick={event => {
        event.stopPropagation();
        void dismiss();
      }}
    />
  );
}

/** Untrusted agent-reported text rendered strictly inside an attributed quote block (never title or Toolroll copy). */
function AgentQuoteBlock({ quote, inline = false }: { quote: NonNullable<BrowserHomeRow["agentQuote"]>; inline?: boolean }) {
  return (
    <figure className={inline ? "so-agent-quote so-agent-quote-inline" : "so-agent-quote"} data-agent-quote="">
      <figcaption className="so-agent-quote-by">
        {quote.attribution}
        {quote.count != null && quote.count > 1 ? ` (${quote.count} reports)` : null}
      </figcaption>
      <blockquote className="so-agent-quote-body"><bdi>{quote.text}</bdi></blockquote>
    </figure>
  );
}

type Answers = Record<string, { note?: string; choice: string; busy: boolean; error: string | null }>;
const QuestionState = createContext<[Answers, Dispatch<SetStateAction<Answers>>] | null>(null);

/** An agent's question, answered in place: the options as radio cards, Answer is one click (the same act as its page). */
function Question({ item, onDone, onSettled }: { item: Item; onSettled: (title: string, words: string) => void; onDone: (id: string, words: string) => void }) {
  const row = item.home!;
  const question = row.question!;
  const csrf = useContext(FormToken);
  const [answers, setAnswers] = useContext(QuestionState)!;
  const key = JSON.stringify([draftSession(csrf), row.id, question]);
  const { choice, busy, error, note = "" } = answers[key] ?? { choice: "", busy: false, error: null };
  const [confirmed, confirm] = useState("");
  const irreversible = question.options.some(one => one.id === choice && "reversible" in one && one.reversible !== true);
  const update = (choice: string, busy = false, error: string | null = null) =>
    setAnswers(previous => ({ ...previous, [key]: { choice, busy, error, note } }));
  const select = (id: string) => { confirm(""); update(id); };
  const mounted = useRef(true);
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const refused = (words: string) => {
    update(choice, false, words);
    if (!mounted.current) onSettled(row.title, words);
  };
  const sending = useRef(false);
  const answer = async () => {
    if (busy || sending.current || !question.options.some(one => one.id === choice) || (irreversible && confirmed !== choice)) return;
    sending.current = true;
    update(choice, true);
    try {
      const body = new URLSearchParams({ csrf, choice });
      if (note.trim()) body.set("note", note);
      if (irreversible) body.set("confirm", "yes");
      const response = await fetch(`/d/${question.id}/answer`, { method: "POST", credentials: "same-origin", redirect: "manual",
        headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }), body, signal: AbortSignal.timeout(ACT_TIMEOUT_MS) });
      if (response.redirected || response.type === "opaqueredirect") throw Error();
      if (!response.ok) {
        const said = await refusalWords(response);
        refused(said ? `${sentence(`Couldn’t answer: ${said}`)} Nothing changed.` : "Couldn’t answer. Nothing changed.");
        return;
      }
      if (response.status !== 200) throw Error();
      if (response.headers.get("content-type")?.includes("application/json")) {
        if ((await response.json()).outcome !== "done") throw Error();
      } else if (await response.text() !== "") throw Error();
      setAnswers(previous => { const next = { ...previous }; delete next[key]; return next; });
      onDone(row.id, "Answered.");
    } catch {
      refused("Couldn’t confirm the answer. Check the question before trying again.");
    } finally { sending.current = false; }
  };
  const group = useQuestionKeys(index => {
    const option = question.options[index];
    if (!option || busy) return false;
    select(option.id);
    return true;
  }, () => { if (choice) void answer(); }, () => {
    const toggle = group.current?.closest(".so-card-deck")?.querySelector<HTMLButtonElement>("[data-minimise]");
    toggle?.focus();
    toggle?.click();
  });
  return <>
    <CardTitle item={item} title={question.text} />
    {question.recap && question.recap !== question.text && <p className="so-open-x">{question.recap}</p>}
    <div ref={group} tabIndex={-1}>
    <KRadios name={`answer-${question.id}`} legend="Choose one" current={choice} onChange={value => { if (!busy) select(value); }}
      items={question.options.map((one, index) => ({ value: one.id, label: `${index + 1}. ${one.label}${one.recommended ? " (Recommended)" : ""}`, text: one.consequence }))} />
    </div>
    <KTextarea aria-label="Add a note" placeholder="Add a note…" rows={2} value={note} disabled={busy}
      onChange={event => {
        const value = event.currentTarget.value;
        setAnswers(previous => ({ ...previous, [key]: { choice, busy, error: null, note: value } }));
      }} />
    {irreversible && <label className="k-label" style={{ display: "flex", alignItems: "center", minHeight: 44 }}><input type="checkbox" checked={confirmed === choice} disabled={busy}
      onChange={event => confirm(event.currentTarget.checked ? choice : "")} /> I understand this can’t be undone.</label>}
    <CardFacts item={item} />
    <div className="k-acts">
      <KButton variant="primary" label="Save & next" disabled={!choice || busy || (irreversible && confirmed !== choice)} busy={busy ? "Sending…" : false} onClick={() => { void answer(); }} />
      <KLinkButton variant="ghost" label="Open the question" href={`/d/${question.id}`} />
    </div>
    {error && <KNotice>{error}</KNotice>}
  </>;
}

/** A release, a flow card or a setup step is never acted on in Work: its line and the one link to its own page. */
const OWN_PAGE: ReadonlySet<BrowserHomeAsk> = new Set(["release", "flow", "setup"]);
/** Each ask's chip under Needs you, and the word its row's act says, when its source names none of its own. A link that
 * only opens a page says where it goes (Review plan, Open result), never an act that hasn't happened. */
const { groups, verbs } = VOCABULARY;
const ASK_CHIP: Readonly<Record<BrowserHomeAsk, string>> = { release: "Release", approve: "Plan ready", answer: "Question", flow: "Flow", wrong: "Failed", review: "Review needed", setup: "Setup", other: groups.you };
const FILTER_LABEL: Record<BrowserHomeAsk, string> = { release: "Releases", approve: "Plans", answer: "Questions", flow: "Flows", wrong: "Failures", review: "Results", setup: "Setup", other: "Other" };
const ASK_ACT: Readonly<Record<BrowserHomeAsk, string>> = { release: "Review", approve: verbs.reviewPlan, answer: "Answer", flow: "Open", wrong: "Open", review: verbs.openResult, setup: "Open", other: "Open" };

type Section = { key: string; label: string; count: number; items: Item[] };

const metaOf = (project: string | null, age: string): string => [project, age.replace(/ ago$/, "")].filter(Boolean).join(" · ");
/** A task carries its projected outcome even inside Needs you. Keep an approval refusal or a changed route
 * visible, and drop only the ordinary plan prompt. Non-task asks have their own line and action. */
function homeItem(row: BrowserHomeRow, task?: BrowserTaskRow): Item {
  const ask = row.ask ?? "other";
  const act = row.action?.label ?? ASK_ACT[ask];
  const plan = ask === "approve" && act === verbs.reviewPlan && (!task?.chip || task.chip === "Plan");
  const chip: Item["chip"] = task && !plan ? task.word : { word: ASK_CHIP[ask], tone: ask === "wrong" ? "failed" : "ask" };
  const detail = task?.ask === "review" ? task.detail ?? task.reviewCheck ?? null
    : plan ? row.plan?.summary ?? task?.detail ?? null
    : row.agentQuote ? row.line : row.reason ?? row.line;
  return { id: row.id, title: row.title, href: row.href, meta: metaOf(row.project ?? task?.project ?? null, row.age), detail: plan ? answerOf(detail) || null : detail, chip, act, home: row, task: task ?? null };
}
const taskItem = (row: BrowserTaskRow, act: string): Item => ({ id: row.id, title: row.title, href: row.href, meta: metaOf(row.project, row.age), detail: row.detail ?? row.reviewCheck ?? null,
  chip: row.word, act, home: null, task: row });

/** Below the Needs-you groups: running, queued, done or stopped (by the row's status rank, as the Tasks list placed them). */
const REST: readonly { key: string; label: string; ranks: readonly number[]; act: string }[] = [
  { key: "running", label: "Running", ranks: [0, 1], act: "Watch" }, { key: "queued", label: "Queued", ranks: [2], act: "Open" },
  { key: "done", label: "Complete", ranks: [3], act: "Open" }, { key: "stopped", label: "Stopped", ranks: [4], act: "Open" },
];

function stillListed(sections: Section[], item: Item) {
  return sections.some(section => section.items.some(one => one.id === item.id && cardIdentity(one) === cardIdentity(item)));
}

/** The sections this view shows: All leads with Needs you, then the rest; Needs you is its groups; any other view is
 * the list's own rows. */
function sectionsOf(view: BrowserWorkView, gone: ReadonlySet<string>, titles: ReadonlyMap<string, string>): Section[] {
  const current = view.list.tabs.find(tab => tab.active)?.key ?? "all";
  // Every group lists every row it holds, in the person's order (no cap: the list's own pages hold later tasks).
  const needs: Section[] = workNeedGroups(view).map(group => {
    const all = group.rows;
    const items = all.filter(row => !gone.has(row.id)).map(row => {
      const project = !row.project && view.project ? view.projectName : row.project;
      const line = row.id.startsWith("turbo:") ? titles.get(row.href) || row.line : row.line;
      return homeItem({ ...row, project, line }, row.task);
    });
    return { key: group.key, label: group.label, count: Math.max(0, group.count - (all.length - items.length)), items };
  }).filter(section => section.items.length > 0 || section.count > 0);
  if (current === "needs-you") return needs;
  if (current !== "all") {
    const rows = view.list.rows.filter(row => !gone.has(row.id));
    return rows.length === 0 ? [] : [{ key: current, label: view.list.tabs.find(tab => tab.active)?.label ?? "", count: rows.length,
      items: rows.map(row => taskItem(row, row.action?.label ?? (row.ask === "decide" ? verbs.reviewPlan : row.ask === "review" ? verbs.openResult : REST.find(one => one.ranks.includes(row.rank))?.act ?? "Open"))) }];
  }
  // A row that waits on you is listed once, under its Needs-you group.
  const grouped = new Set(view.needs.flatMap(group => group.rows.map(row => row.id)));
  const rows = view.list.rows.filter(row => !gone.has(row.id) && row.need === undefined && !grouped.has(row.id) && row.ask === null);
  return [...needs, ...REST.map(one => {
    const items = rows.filter(row => one.ranks.includes(row.rank)).map(row => taskItem(row, one.act));
    return { key: one.key, label: one.label, count: items.length, items };
  }).filter(section => section.items.length > 0)];
}

/** The task a link names (`?task=`), when it isn't a row on screen: read through its own page like any other. */
const namedItem = (id: string): Item => ({ id, title: id, href: `/t/${encodeURIComponent(id)}`, meta: "", detail: null, chip: { word: "", tone: "" }, act: "Open", home: null, task: null });
/** The address with the selection in it (replaced, never pushed: Back leaves Work, as it always did). */
function keepSelection(id: string | null): void {
  const url = new URL(window.location.href);
  if (id === null) url.searchParams.delete("task"); else url.searchParams.set("task", id);
  window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
}

/** What happened to an act whose selection had moved on: said once above the list, against its own task. */
type Said = { title: string; words: string; version?: string } | null;

const DECIDE_ACT: DecideDeckActApi = { ACT_TIMEOUT_MS, mintedNonce, mintRead, postInPlace, selectionRead, sentence, snapshotOf, taskViewOf };

export type DecideDeckSlot = ComponentType<{ project: string | null; projectName: string; listHref: string; act?: DecideDeckActApi }>;

/** The filter owns the shell's live total on Work. Standalone lists keep their own count. */
function WorkNeedsCount({ workspace }: { workspace: BrowserWorkspace }) {
  const { count, saturated } = useNeeds(workspace);
  return <><KCount n={count} ink />{saturated && "+"}</>;
}

// Unsent notes live for this signed-in Home view only. A different version never inherits feedback.
const FeedbackDrafts = createContext<Map<string, string> | null>(null);

export function WorkView({ view, DecideDeck, ForYou, workspace }: { view: BrowserWorkView; DecideDeck?: DecideDeckSlot; ForYou?: typeof ForYouSlot; workspace?: BrowserWorkspace | null }) {
  const csrf = useContext(FormToken);
  const [drafts] = useState(() => new Map<string, string>());
  const questions = useState<Answers>({});
  const [query, search] = useState("");
  // A late approval can reload after the person has already typed on another card.
  const typed = useRef({ answers: questions[0], query });
  typed.current = { answers: questions[0], query };
  const phone = useMedia("(max-width: 760px)");
  const oneColumn = useMedia(WORK_ONE_COLUMN);
  const menu = useKMenu();
  const drawer = useMedia(WORK_DRAWER) && !oneColumn;
  // Rows acted on here leave at once; Work's own re-read then agrees (or puts one back if it still waits).
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [departing, setDeparting] = useState<Item | null>(null);
  // Rows still on their way out. Leaving the page ends them; only Work's re-read still happens, at once.
  const leaves = useRef(new Set<number>());
  useEffect(() => {
    const timers = leaves.current;
    return () => {
      if (timers.size === 0) return;
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
      nudge();
    };
  }, []);
  const [said, setSaid] = useState<Said>(null);
  useLayoutEffect(() => {
    const { homeApproval, ...state } = window.history.state ?? {};
    if (!homeApproval) return;
    window.history.replaceState(state, "");
    if (homeApproval.session !== draftSession(csrf)) return;
    setSaid(homeApproval.receipt);
    search(homeApproval.query ?? "");
    questions[1](homeApproval.notes ?? {});
    for (const [key, note] of homeApproval.drafts ?? []) drafts.set(key, note);
  }, []);
  const [dismissErrors, setDismissErrors] = useState<Record<number, string>>({});
  const [ask, filter] = useState<BrowserHomeAsk | null>(null);
  const [snoozed, snooze] = useState(new Set<string>());
  const [batch, setBatch] = useState<{ items: Item[]; kind: BatchItem["kind"]; trigger: HTMLElement } | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [moveOpen, setMoveOpen] = useState<{ tasks: MoveTaskRef[]; trigger: HTMLElement | null } | null>(null);
  const [MoveDialog, setMoveDialog] = useState<ComponentType<{
    tasks: readonly MoveTaskRef[];
    csrf: string;
    trigger: HTMLElement | null;
    onClose: () => void;
    onMoved: (result: { moved: { rootId: string; itemId: string; title: string }[]; itemId: string; itemHref: string }) => void;
  }> | null>(null);
  const presence = useWorkspacePresence();
  const [teamFilter, setTeamFilter] = useState<TeamFilter>("everyone");
  useEffect(() => { setGone(new Set()); }, [view]);
  const movableById = new Map(view.list.rows.filter(r => r.movable === true && !r.need?.blocker && !gone.has(r.id)).map(r => [r.id, r.title]));
  const togglePick = (id: string) => {
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };
  const openMoveDialog = (trigger: HTMLElement | null) => {
    const chosen: MoveTaskRef[] = [...picked].flatMap(id => {
      const title = movableById.get(id);
      return title === undefined ? [] : [{ id, title }];
    });
    if (chosen.length === 0) return;
    setMoveOpen({ tasks: chosen, trigger });
    if (MoveDialog === null) {
      void import("./move-to-roadmap-dialog.js").then(mod => { setMoveDialog(() => mod.MoveToRoadmapDialog); });
    }
  };
  // Home projects a generic line for step requests. Resolve all visible titles in one bounded list read.
  const [titles, setTitles] = useState(new Map<string, string>());
  const requests = view.needs.flatMap(group => group.rows.filter(row => row.id.startsWith("turbo:")).map(row => row.id)).join();
  useEffect(() => {
    if (!requests) return;
    const controller = new AbortController();
    fetch("/engine/direct-chats", { cache: "no-store", headers: { accept: "application/json" }, signal: controller.signal }).then(async response => {
      const list = response.ok ? await response.json() as DirectChatsList : { threads: [] };
      if (!controller.signal.aborted) setTitles(new Map(list.threads.map(t => ["/direct-chats/" + t.id, t.title])));
    }).catch(() => { /* The server's Claude Direct Chat label and link still work. */ });
    return () => controller.abort();
  }, [requests]);
  const rawSections = useMemo(() => sectionsOf(view, gone, titles), [view, gone, titles]);
  const latestSections = useRef(rawSections);
  useLayoutEffect(() => { latestSections.current = rawSections; }, [rawSections]);
  const byTeam = teamFilter === "everyone" || presence === null || presence.seeded === true
    ? rawSections
    : rawSections
        .map(section => {
          const filtered = section.items.filter(item => matchesTeamFilter(item.id, teamFilter, presence));
          return { ...section, items: filtered, count: filtered.length };
        })
        .filter(section => section.items.length > 0);
  const triage = view.list.tabs.some(tab => tab.active && tab.key === "needs-you") && view.list.layout === "list" && !view.deck;
  const needle = triage ? query.trim().toLowerCase() : "";
  const asks = new Set(byTeam.flatMap(section => section.items.flatMap(item => item.home?.ask ?? [])));
  const blockers: Item[] = [];
  // The task a link named (?task=), as the page's own address says it: the server's render and the browser's agree.
  const named = searchOf(usePagePath()).get("task");
  // Linked tasks lead as one item each. Choosing or filtering works on the plain rows, and on a plan only its group lists.
  const plain = selecting || !!needle || !!ask || teamFilter !== "everyone";
  const linked = !plain || !view.forYou ? view.forYou : triage ? { ...view.forYou, grouped: [], groups: view.forYou.groups.filter(one => one.before && (!ask || ask === "approve")
    && `${one.id} ${one.title}`.toLowerCase().includes(needle) && matchesTeamFilter(one.id, teamFilter, presence)) } : undefined;
  const grouped = new Set(linked?.grouped);
  const sections = byTeam.flatMap(section => {
    const visible = section.items.filter(item => {
      if (triage && ((snoozed.size > 0 && snoozed.has(snoozeKey(item))) || (ask && item.home?.ask !== ask))) return false;
      if (needle && ![item.id, item.title, item.detail, item.meta, item.home?.line].join(" ").toLowerCase().includes(needle)) return false;
      if (item.home?.blocker) { blockers.push(item); return false; }
      if (grouped.has(item.id) && item.id !== named) return false;
      return true;
    });
    return visible.length ? [{ ...section, items: visible, count: needle || (triage && ask) ? visible.length : section.count - section.items.length + visible.length }] : [];
  });
  const items = sections.flatMap(section => section.items);
  const cards = sections.filter(section => view.needs.some(group => group.key === section.key));
  const rest = sections.filter(section => !cards.includes(section));
  const leaving = departing && stillListed(rawSections, departing) ? departing.id : null;
  const leavingDecision = leaving && (departing?.home?.ask === "approve" || departing?.home?.ask === "answer");
  const others = cards.flatMap(section => section.items), waiting = others.filter(item => item.id !== leaving);
  const [selected, setSelected] = useState<string | null>(named ?? waiting[0]?.id ?? null);
  // The latest choice, for a late answer: it must not move the person off a row they picked meanwhile.
  const selectedNow = useRef(selected);
  selectedNow.current = selected;
  // The drawer opens only for a row the person chose (or one a link named); a wide desk always shows the panel.
  const [open, setOpen] = useState<boolean>(named !== null);
  const list = useRef<HTMLDivElement>(null);
  const [collapsed, collapse] = useState<string | null>(null);
  const choose = (id: string, opened = true) => { collapse(null); setSelected(id); setSaid(null); if (opened) { setOpen(true); keepSelection(id); } };
  // A named task outside this page can still be opened. A card that just left the deck has already
  // been handled, so advance in place and keep the replacement selected across live reordering.
  const lastCard = useRef<{ id: string; index: number } | null>(null);
  const previous = lastCard.current;
  const advanced = previous?.id === selected && !waiting.some(one => one.id === selected);
  const selectedItem = advanced ? waiting[previous.index] ?? waiting[0] : items.find(one => one.id === selected && one.id !== leaving);
  const outside = !advanced && named !== null && named === selected && !gone.has(named) && named !== leaving && !selectedItem;
  const shown = selectedItem ?? (outside ? namedItem(named) : waiting[0] ?? (drawer || oneColumn ? null : items.find(one => one.id !== leaving) ?? null));
  const shownId = shown?.id ?? null;
  const active = shown?.home ? shown : waiting[0];
  useLayoutEffect(() => {
    lastCard.current = shown?.home ? { id: shown.id, index: waiting.indexOf(shown) } : null;
    if (advanced || (selected === null && shown?.home)) {
      const next = shown?.home ? shown.id : null;
      setSelected(next);
      if (advanced) keepSelection(next);
    }
  });
  const stage = useRef<HTMLDivElement>(null);
  const pickCard = (id: string) => {
    choose(id);
    const top = stage.current?.getBoundingClientRect().top;
    if (top != null && list.current && top < list.current.getBoundingClientRect().top) stage.current?.scrollIntoView?.({ block: "start" });
  };
  const done = (id: string, words: string, version?: string) => {
    const at = items.findIndex(one => one.id === id);
    const remaining = items.filter(one => one.id !== id);
    const next = remaining[at]?.home ? remaining[at] : remaining.find(one => one.home) ?? remaining[at] ?? null;
    const receipt = { title: items[at]?.title ?? id, words, ...(version ? { version } : {}) };
    setSaid(receipt);
    // A late reply can belong to a previous question or run on this very same task.
    const handled = items[at];
    const reload = workspace?.sensitive && handled?.home?.ask === "approve";
    const replaced = handled && !stillListed(latestSections.current, handled);
    if (replaced && !reload) { nudge(); return; }
    if (!replaced && (selectedNow.current === id || selectedNow.current === null || shownId === id && selectedNow.current === selected)) {
      setSelected(next?.id ?? null);
      keepSelection(next?.id ?? null);
      if (drawer) setOpen(false);
    }
    // Carry the receipt and unsent text only. Never restore a choice, confirmation or password.
    if (reload) {
      const url = new URL(window.location.href);
      url.searchParams.delete("confirm");
      url.searchParams.delete("planVersion");
      const notes: Answers = {};
      for (const [key, { note }] of Object.entries(typed.current.answers)) {
        if (note) notes[key] = { note, choice: "", busy: false, error: null };
      }
      const homeApproval = { session: draftSession(csrf), receipt, drafts, notes, query: typed.current.query };
      window.history.replaceState({ ...window.history.state, homeApproval }, "", url);
      window.location.reload();
      return;
    }
    setDeparting(handled ?? null);
    // Work re-reads only once the row has gone: a read that landed first would clear `gone` and the row would then stay
    // hidden even where the task still waits on the person for something else.
    const timer = window.setTimeout(() => {
      leaves.current.delete(timer);
      if (!handled || stillListed(latestSections.current, handled)) setGone(previous => new Set([...previous, id]));
      setDeparting(current => current === handled ? null : current);
      nudge();
    }, reducedMotion() ? 0 : LEAVE_MS);
    leaves.current.add(timer);
  };
  const settled = (title: string, words: string) => { setSaid({ title, words }); };
  const move = (step: number) => {
    const at = items.findIndex(one => one.id === shownId);
    const next = items[Math.max(0, Math.min(items.length - 1, at + step))];
    if (!next) return;
    choose(next.id);
    list.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(next.id)}"] .k-row-t`)?.focus();
  };
  const runningCount = view.list.tabs.find(one => one.key === "running")?.count ?? 0;
  const doneCount = view.list.tabs.find(one => one.key === "completed")?.count ?? 0;
  const errorCount = view.list.rows.filter(one => one.status.tone === "problem").length;
  const notifPrefs = useNotificationPreferences();
  const needsCount = view.forYou?.count ?? view.needsCount;
  useEffect(() => {
    updateWebAppBadge({ needs: needsCount, error: errorCount, working: runningCount, done: doneCount }, notifPrefs);
  }, [needsCount, errorCount, runningCount, doneCount, notifPrefs]);
  const current = view.list.tabs.find(tab => tab.active)?.key ?? "all";
  const deckOn = view.deck === true;
  const deckHref = view.project ? `/?project=${encodeURIComponent(view.project)}&view=deck` : "/?view=deck";
  const needsHref = view.list.tabs.find(one => one.key === "needs-you")?.href ?? "/";
  // Needs you · (Deck when opted in) · All · Running · Queued · Done (Ready stays an address: Needs you's Review group holds it).
  const baseSegments = SEGMENTS.flatMap(([key, label]) => {
    const tab = view.list.tabs.find(one => one.key === key);
    if (!tab) return [];
    const count = key === "needs-you" && workspace?.needsYou?.scope === view.project
      ? <WorkNeedsCount workspace={workspace} /> : <KCount n={tab.count} ink={key === "needs-you"} />;
    const tone = key === "needs-you" ? "ask" : key === "running" ? "live" : key === "completed" ? "done" : null;
    return [{ key, label, href: tab.href, count: <>{tone && tab.count > 0 && <RowStatusGlyph tone={tone} />}{count}</> }];
  });
  const segments = view.swipeDecide === true
    ? [...baseSegments.slice(0, 1), { key: "deck", label: "Deck", href: deckHref }, ...baseSegments.slice(1)]
    : baseSegments;
  const panel = shown === null || shown.home ? null
    : <WorkPanel key={shown.id} item={shown} onDone={done} onSettled={settled} onClose={drawer ? () => setOpen(false) : null} />;
  const board = !deckOn && view.list.layout === "board";
  // Newest / Oldest first, beside the views, wherever two or more decisions are listed (never a line of its own).
  const order = view.list.order ?? "newest";
  const sortable = !deckOn && !board && view.needsCount > 1 && (current === "needs-you" || current === "all");
  // The plan's windows and budgets in one line, for whoever runs the installation (the server sends them to no one else).
  const usageTiles = view.list.limits !== null && view.list.limits.tiles.length > 0 ? usageSummary(view.list.limits) : null;
  const sort = (next: NeedsOrder) => {
    if (next === order) return;
    keepNeedsOrder(next);
    window.location.assign(withNeedsOrder(window.location.href, next));
  };
  const selectable = !deckOn && !board && view.list.canMoveToRoadmap === true && movableById.size > 0;
  const select = { label: selecting ? "Done selecting" : "Select", act: () => { setSelecting(!selecting); setPicked(new Set()); } };
  // Under a group, a task opens in place once it is chosen, not by itself.
  const upFirst = !!linked?.groups.length, inPlace = !upFirst || open;
  const home = !board && !deckOn && (current === "all" || current === "needs-you");
  const activeFilter = board ? "" : deckOn ? "deck" : current;
  const filters = segments.filter(one => one.key !== "needs-you" && one.key !== "all");
  const chosen = items.filter(item => picked.has(item.id));
  const kind = chosen[0]?.home?.ask;
  const together = home && chosen.length > 0 && chosen.length === picked.size && kind && chosen.every(item =>
    item.home?.ask === kind && item.task?.chip === chosen[0]?.task?.chip && batchEligible(item.task));
  const batchButton = (act: BatchItem["kind"], label: string, key: string) =>
    <KButton sm label={label} aria-keyshortcuts={key} onClick={event => setBatch({ kind: act, items: chosen, trigger: event.currentTarget })} />;
  const changeFilter = () => setPicked(new Set());
  useEffect(changeFilter, [view.project, current]);
  // Live updates arrive while someone is ticking: the ticks stay, less any task no longer on screen, which an act must
  // never reach.
  useEffect(() => {
    const here = new Set(items.filter(item => movableById.has(item.id)).map(item => item.id));
    setPicked(prev => [...prev].every(id => here.has(id)) ? prev : new Set([...prev].filter(id => here.has(id))));
  });
  useEffect(() => {
    if (!triage && !selecting) return;
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey ||
          document.querySelector('[aria-modal=true]:not([hidden]),dialog[open]') ||
          (event.target instanceof Element && event.target.closest('input:not([type=checkbox]),textarea,select,[contenteditable],[role=textbox],.xterm,[role=menu]'))) return;
      const target = event.key === "/" ? list.current?.querySelector<HTMLInputElement>('input[type=search]')
        : ["a", "r", "e"].includes(event.key) ? list.current?.querySelector<HTMLButtonElement>(`[aria-keyshortcuts="${event.key}"]`) : null;
      if (!target) return;
      event.preventDefault();
      if (event.key === "/") target.focus(); else target.click();
    };
    document.addEventListener("keydown", keyDown);
    return () => document.removeEventListener("keydown", keyDown);
  }, [triage, selecting]);
  const tools = <div className="so-work-tools">
    <KLinkSeg label="Show" current={activeFilter} items={oneColumn ? baseSegments.slice(0, 2) : segments} />
    {oneColumn && filters.length > 0 && <KButton variant="ghost" lead="chevron" label={filters.find(one => one.key === activeFilter)?.label ?? "Status"}
      aria-haspopup="dialog" onClick={event => menu(event.currentTarget, "Status", filters.map(one => ({
        label: one.label, current: one.key === activeFilter, act: () => { if (one.key !== activeFilter) window.location.assign(one.href); },
      })))} />}
    {!oneColumn && sortable && <span data-needs-order={order}><NeedsOrderSelect order={order} onChange={sort} /></span>}
    {!oneColumn && selectable && <KButton sm variant={selecting ? "tinted" : "ghost"} label={select.label}
      aria-pressed={selecting} data-work-select-toggle="" onClick={select.act} />}
    <ToolsMenu view={view.list} more={[
      ...(oneColumn && selectable ? [select] : []),
      ...(oneColumn && sortable ? (["newest", "oldest"] as const).map(next => ({ label: ORDER_WORDS[next], current: next === order, act: () => sort(next) })) : []),
      { label: "Roadmap", href: "/roadmap" }, { label: "Archive", href: "/archive" },
      board ? { label: "List", href: view.list.layouts.list } : { label: "Board", href: view.list.layouts.board },
    ]} />
  </div>;
  const sectionView = (section: Section) => <section key={section.key} className="so-work-grp" aria-label={`${section.label}, ${section.count}`} data-group={section.key}>
    <KGroup label={section.label} count={<KCount n={section.count} />} />
    {section.items.map(item => {
      const canPick = selecting && movableById.has(item.id);
      const checked = canPick && picked.has(item.id);
      const problemId = harnessProblemIdOf(item.id);
      const error = problemId === null ? undefined : dismissErrors[problemId];
      return <div key={item.id} data-row={item.id} data-selected={item.id === shownId && !oneColumn && inPlace ? "" : undefined}
        className={`${item.id === leaving ? "so-ti-leave" : ""}${canPick ? " so-work-row-pick" : ""}`.trim() || undefined}
        onClick={event => {
          const target = event.target as HTMLElement;
          if (target.closest("input, form, button, .so-waits a")) return;
          if (canPick) {
            if (target.closest("a")) event.preventDefault();
            togglePick(item.id);
            return;
          }
          if (item.id.startsWith("turbo:")) {
            if (!target.closest("a")) event.currentTarget.querySelector<HTMLAnchorElement>(".k-row-t")?.click();
            return;
          }
          if ((oneColumn && !item.home) || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
          // The row is one choice: its title and its act both select it, in place.
          if (target.closest("a")) event.preventDefault();
          if (item.home) { pickCard(item.id); return; }
          if (drawer) event.currentTarget.querySelector<HTMLElement>(".k-row-t")?.focus({ preventScroll: true });
          choose(item.id);
        }}>
        {canPick && (
          <input type="checkbox" className="so-work-check" aria-label={`Select ${item.title}`}
            checked={checked} data-work-pick={item.id} onChange={() => togglePick(item.id)} />
        )}
        <WorkRowBody item={item} section={section.label} project={view.project ? view.projectName : null}
          presence={presenceSummary(presence?.tasks[item.id])} error={error}
          dismiss={problemId === null ? null : <DismissHarnessProblemButton problemId={problemId} rowId={item.id} onDone={done}
            onError={message => setDismissErrors(previous => ({ ...previous, [problemId]: message }))} />} />
      </div>;
    })}
  </section>;
  return <FeedbackDrafts.Provider value={drafts}><QuestionState.Provider value={questions}><div className="so-home so-work" data-kit-page data-work data-work-view={deckOn ? "deck" : current}>
    {phone ? tools : home ? <div className="k-tb">
      <span className="k-tb-ctx">{view.projectName}</span><span className="k-grow" />{tools}
    </div> : <KPageHeader title="Work" ctx={view.projectName} right={tools} />}
    {view.setup && <p className="so-work-setup" data-work-setup><a className="k-link" href={view.setup}>Finish setup</a></p>}
    {deckOn ? (
      view.swipeDecide === true && DecideDeck !== undefined ? (
        <DecideDeck project={view.project} projectName={view.projectName} listHref={needsHref} act={DECIDE_ACT} />
      ) : (
        <KEmpty
          title="Swipe to decide is off on this device."
          text="Turn it on in Settings → Appearance to review decisions as a deck."
          action={<KLinkButton sm label="Open Appearance settings" href="/settings/general?section=appearance" />}
        />
      )
    ) : <>
    {presence !== null && presence.accounts.length > 1 && !board && (
      <div className="so-work-team-filter" role="group" aria-label="Team filter" data-team-filter={teamFilter}
        style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
        {([["everyone", "Everyone"], ["mine", "Assigned to me"], ["team", "Waiting on team"], ["unassigned", "Unassigned"]] as const).map(([key, label]) => (
          <KButton key={key} sm variant={teamFilter === key ? "tinted" : "ghost"} label={label}
            aria-pressed={teamFilter === key} onClick={() => { setTeamFilter(key); changeFilter(); }} />
        ))}
      </div>
    )}
    <div className={`so-triage so-work-split${panel !== null && !drawer && !oneColumn ? " has-panel" : ""}`}>
      <div className="so-work-feed">
        <div className="so-tri-list so-work-list so-inset" ref={list} aria-label="Tasks" onKeyDown={event => {
          const target = event.target as HTMLElement;
          if (board || target.closest("input,textarea,select,button")) return;
          if (oneColumn) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); move(event.key === "ArrowDown" ? 1 : -1); }
        }}>
          {/* The sidebar and the Needs you filter already name the page and its count, as on Mac and iPhone. */}
          {home && <h1 className="so-sr-only">Work</h1>}
          {said && <div className={leavingDecision ? "so-work-cards" : "so-home-approved"} role="status">
            <div className={leavingDecision ? "so-work-slide" : undefined} data-work-said><span className="so-work-said-t">{said.title}</span> {said.words}</div>
            {!leavingDecision && said.version && <details className="k-note"><summary>Approval version {said.version.slice(0, 12)}</summary>
              <code style={{ overflowWrap: "anywhere" }}>{said.version}</code></details>}
          </div>}
          {triage && (view.needsCount > 5 || query || ask || snoozed.size > 0) && <div className="so-work-filters">
            <KFilter label="Search this page" value={query} onChange={value => { search(value); changeFilter(); }} />
            {(asks.size > 1 || ask) && [null, ...new Set([...asks, ...(ask ? [ask] : [])])].map(key =>
              <KButton sm key={key ?? "all"} variant={ask === key ? "tinted" : "ghost"} aria-pressed={ask === key}
                label={key ? FILTER_LABEL[key] : "All"} onClick={() => { filter(key); changeFilter(); }} />)}
            {snoozed.size > 0 && <KButton sm label="Show snoozed" onClick={() => snooze(new Set())} />}
          </div>}
          {blockers.map(item => {
            const row = item.home!, blocker = row.blocker!;
            return <section className="so-work-blocker" key={item.id}>
              <strong>{blocker.reason}{row.project && ` · ${row.project}`}</strong>
              {row.action && <KLinkButton sm label={row.action.label} href={row.action.href} />}
              <KDisclose summary={`${blocker.count} tasks waiting`}>
                {blocker.tasks.map(id => <a className="k-link" key={id} href={`/t/${encodeURIComponent(id)}`}>{id}</a>)}
                {blocker.tasks.length < blocker.count && <a className="k-link" href={view.list.tabs.find(tab => tab.key === "queued")?.href}>More queued tasks</a>}
              </KDisclose>
            </section>;
          })}
          {selecting && !board && (
            <div className="so-work-select-bar" role="region" aria-label="Bulk actions" data-work-select-bar="">
              <span className="k-note">{picked.size} selected</span>
              <span className="k-grow" />
              {together && kind === "review" && batchButton("accept", "Accept", "a")}
              {together && kind === "wrong" && batchButton("retry", "Retry", "r")}
              {together && batchButton("archive", "Archive", "e")}
              {triage && chosen.length > 0 && <KButton sm variant="ghost" label="Snooze" title="Hide until you leave this page"
                onClick={() => { snooze(new Set([...snoozed, ...chosen.map(snoozeKey)])); select.act(); }} />}
              <KButton sm label="Move to Roadmap" disabled={picked.size === 0} data-work-bulk-move=""
                onClick={event => openMoveDialog(event.currentTarget)} />
              <KButton sm variant="ghost" label="Clear" onClick={() => { setPicked(new Set()); setSelecting(false); }} />
            </div>
          )}
          {upFirst && ForYou && <Suspense><HydrationMark /><ForYou view={linked} lead={!inPlace} /></Suspense>}
          {view.empty ? <KEmpty title={view.empty.title} />
            : board ? <TaskBoard view={view.list} match={() => true} />
            : sections.length === 0 && (blockers.length > 0 || upFirst) ? null
            : sections.length === 0 && triage && (needle || ask || snoozed.size) ? <KEmpty title={needle || ask ? "No matches on this page." : "All visible tasks snoozed."} />
            : sections.length === 0 ? <KEmpty title={current === "needs-you" ? "Nothing needs you." : view.list.empty?.text ?? "Nothing here."}
              {...(view.list.empty?.action && current !== "needs-you" ? { action: <KLinkButton sm label={view.list.empty.action.label} href={view.list.empty.action.href} /> } : {})} />
            : <>
              {cards.length > 0 && <div className="so-work-stage" ref={stage}>
                {active && !selecting && inPlace && <WorkCards items={waiting} active={active} narrow={oneColumn} choose={pickCard} collapsed={collapsed} collapse={collapse}>
                  {shown === active || oneColumn || drawer
                    ? <WorkPanel key={cardIdentity(active)} item={active} secure={workspace?.sensitive === true} onDone={done} onSettled={settled} onClose={null} />
                    : <><CardTitle item={active} /><KButton label="Show card" onClick={() => pickCard(active.id)} /></>}
                </WorkCards>}
                {(!oneColumn || selecting || upFirst) && <div className="so-card-index">{(upFirst && !plain ? [{ key: "other", label: linked.labels.other, items: others,
                  count: Math.max(others.length, linked.count - linked.groups.length - blockers.length - gone.size - snoozed.size) }] : cards).map(sectionView)}</div>}
              </div>}
              {rest.map(sectionView)}
            </>}
          {usageTiles && <p className="k-foot so-work-pages" data-usage-summary>Usage: <a href="/spend">{usageTiles.map((one, idx) => <Fragment key={one.key}>{idx > 0 && " · "}<span data-limit={one.key}>{one.text}</span></Fragment>)}</a></p>}
          {!board && current === "completed" && view.list.archived && !view.list.archived.active && <p className="k-foot so-work-pages"><a href={view.list.archived.href}>Archived tasks · {view.list.archived.count}</a></p>}
          {!board && (view.list.pages.first || view.list.pages.next) && <p className="k-foot so-work-pages">
            {view.list.pages.first && <a href={view.list.pages.first}>First page</a>}{view.list.pages.first && view.list.pages.next && " · "}{view.list.pages.next && <a href={view.list.pages.next} rel="next">Next page</a>}
          </p>}
        </div>
        <HomeComposer key={JSON.stringify([csrf, view.project])} view={view} user={workspace?.user ?? ""} phone={phone} />
      </div>
      {panel && !oneColumn && !drawer && <section className="so-tri-open so-work-panel" aria-label="Selected task" aria-live="polite" data-work-panel>{panel}</section>}
    </div>
    {drawer && open && panel !== null && <WorkDrawer onClose={() => setOpen(false)}>{panel}</WorkDrawer>}
    {batch && <BatchReview {...batch} onClose={() => setBatch(null)} onFinish={({ done, stopped, error }) => {
      setBatch(null); setPicked(new Set()); setSelecting(false);
      if (batch.kind !== "retry") setGone(prev => new Set([...prev, ...done]));
      const past = { accept: "accepted", retry: "retried", archive: "archived" }[batch.kind];
      setSaid({ title: `${done.length} ${past}.`, words: stopped ? `Stopped at ${stopped}. ${error}` : "" });
      nudge();
    }} />}
    {moveOpen !== null && MoveDialog !== null && (
      <MoveDialog
        tasks={moveOpen.tasks}
        csrf={csrf}
        trigger={moveOpen.trigger}
        onClose={() => setMoveOpen(null)}
        onMoved={res => {
          const movedIds = res.moved.map(one => one.rootId);
          setGone(prev => new Set([...prev, ...movedIds]));
          setPicked(new Set());
          setSelecting(false);
          setMoveOpen(null);
          setSaid({
            title: movedIds.length === 1 ? (res.moved[0]?.title ?? movedIds[0]!) : `${movedIds.length} tasks`,
            words: `Moved to Roadmap → ${res.itemId}.`,
          });
          nudge();
        }}
      />
    )}
    </>}
  </div></QuestionState.Provider></FeedbackDrafts.Provider>;
}

/** Paging changes the selected row, not the contents of every row in the index. */
const WorkRowBody = memo(function WorkRowBody({ item, section, project, presence, error, dismiss }: {
  item: Item; section: string; project: string | null; presence: string | null; error: string | undefined; dismiss: ReactNode;
}) {
  const diff = item.task?.diff;
  const working = item.home === null && item.chip.tone === "live" && item.task?.rank === 1 && !item.task.blocked;
  const check = item.home && item.task?.reviewCheck;
  const showWord = !item.task?.blocked && (item.home !== null || item.chip.word !== section) && !item.detail?.startsWith(item.chip.word + " ");
  const detail = item.detail !== item.chip.word && item.detail !== item.title && !(working && item.detail === "An agent is working on it.") ? item.detail : null;
  const meta = [
    ...(item.home?.plan?.facts ?? []),
    check && check !== item.detail && check !== item.chip.word ? check : null,
    !item.home?.project && !item.task?.project ? project : null,
    item.meta, presence,
  ].filter(Boolean).join(" · ");
  const quote = item.home?.agentQuote;
  const separator = !working && showWord ? " · " : "";
  const description = item.task?.waitsFor ? <>{separator}<LinkedWords words={item.task.waitsFor} /></>
    : !detail || item.home?.plan ? null
    : quote || !detail.includes("`") ? separator + detail : <>{separator}<WithCode text={detail} /></>;
  const action = item.home?.action ?? item.task?.need?.action ?? item.task?.action;
  const link = item.act === verbs.openResult && action ? action.href : item.href;
  const navigate = item.act === verbs.openResult || item.act === "Open";
  const notifPrefs = useNotificationPreferences();
  const rawGlyph = {
    word: item.task?.blocked ? groups.you : item.chip.word,
    tone: item.task?.blocked ? "ask" as const : (item.chip.tone || (item.home ? "ask" as const : "" as const)),
    verified: item.chip.tone !== "failed" && !!item.task?.reviewCheck,
  };
  const glyphState = statusStateOf(rawGlyph);
  return <KRow href={link} title={item.title}
    glyph={{ ...rawGlyph, state: showListBadgeFor(glyphState, notifPrefs) ? glyphState : "idle" }}
    desc={working ? <span role="status" aria-label={item.chip.word}>{description}</span> : <>
      {showWord && <KChip word={item.chip.word} tone={item.chip.tone} dot={false} />}
      {description}</>}
    meta={<>
      {diff && <><span className="so-work-diff"><span>+{diff.additions}</span> <span>−{diff.deletions}</span></span>{meta && " · "}</>}
      {meta}
    </>}
    action={item.task?.tidy?.label === "Restore"
      ? <RestoreAct tidy={item.task.tidy} />
      : dismiss ?? (item.home ? undefined : navigate ? item.act
        : <KLinkButton sm label={item.act} href={action?.href ?? item.href} />)}
    message={error || quote || item.task?.fileOverlap ? <>
      <FileOverlap line={item.task?.fileOverlap} />
      {error && <KNotice>{error}</KNotice>}
      {quote && <AgentQuoteBlock quote={quote} inline />}
    </> : undefined} />
});

/** The segments, in Work's order and words. */
const SEGMENTS: readonly (readonly [key: string, label: string])[] = [["needs-you", groups.you], ["all", "All"], ["running", "Running"], ["queued", "Queued"], ["completed", groups.done]];
/** How long an acted-on row takes to leave the list (none with reduced motion). */
const LEAVE_MS = 200;
const reducedMotion = (): boolean => matches("(prefers-reduced-motion: reduce)");

/** 901-1149px: the panel over the list (Escape, the close button or Back closes it; the list stays where it was). */
function WorkDrawer({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const [trigger] = useState<HTMLElement | null>(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return <ShellOverlay className="so-work-drawer" label="Selected task" trigger={trigger} onClose={onClose}>
    <div data-view="work" className="so-work-drawer-v"><div className="so-home so-work so-work-drawer-b" data-work-panel>{children}</div></div>
  </ShellOverlay>;
}

/** Selected harness-problem panel: Toolroll heading, attributed quote block, recovery copy, Dismiss + Open link. */
function HarnessProblemPanel({
  item,
  problemId,
  kicker,
  onDone,
}: {
  item: Item;
  problemId: number | null;
  kicker: ReactNode;
  onDone: (id: string, words: string) => void;
}) {
  const row = item.home!;
  const [error, setError] = useState<string>("");
  return <>
    {kicker}
    <CardTitle item={item} />
    {row.line && <p className="so-open-x">{answerOf(row.line)}</p>}
    {row.agentQuote != null && <AgentQuoteBlock quote={row.agentQuote} />}
    <CardFacts item={item} />
    <div className="k-acts">
      {problemId !== null && (
        <DismissHarnessProblemButton
          problemId={problemId}
          rowId={row.id}
          variant="primary"
          sm={false}
          onDone={onDone}
          onError={setError}
        />
      )}
      {row.action && <KLinkButton label={row.action.label} href={row.action.href} />}
    </div>
    {error !== "" && <KNotice>{error}</KNotice>}
  </>;
}

/** The selected item: what it is, and the one act that resolves it. A plan waiting for approval is read and approved here
 * (home-approval.tsx); a question is answered here; a release, a flow card or a setup step opens its own page; anything
 * else is the task as its own page reads it. */
function WorkPanel({ item, onDone, onSettled, onClose, secure }: { item: Item; secure?: boolean; onDone: (id: string, words: string, version?: string) => void; onSettled: (title: string, words: string) => void; onClose: (() => void) | null }) {
  const row = item.home;
  const close = onClose === null ? null : <KButton variant="ghost" sm iconOnly="x" label="Close" onClick={onClose} />;
  const kicker = (full: boolean, href = item.act === verbs.openResult ? row?.action?.href ?? item.href : item.href) => <div className="so-open-k"><span>{row ? kindOf(item) : item.meta}</span><span className="k-grow" />
    {full && <a className="k-link" href={href} data-work-open>{href === item.href ? "Open full page" : "Inspect changes"}</a>}{close}</div>;
  if (row !== null && row.id.startsWith("harness-problem:")) {
    const problemId = harnessProblemIdOf(row.id);
    return <HarnessProblemPanel item={item} problemId={problemId} kicker={kicker(false)} onDone={onDone} />;
  }
  if (row !== null && row.id.startsWith("project-access:")) {
    const repoPath = row.id.slice("project-access:".length);
    return <>
      {kicker(false)}
      <CardTitle item={item} />
      {row.line && <p className="so-open-x"><WithCode text={answerOf(row.line)} /></p>}
      <CardFacts item={item} />
      <div className="k-acts">
        <PostForm action="/projects/retry-access">
          <input type="hidden" name="repo" value={repoPath} />
          <input type="hidden" name="action" value="retry" />
          <KButton variant="primary" type="submit" label="Try again" />
        </PostForm>
        <KLinkButton variant="ghost" label="Open Projects" href="/projects" />
      </div>
    </>;
  }
  if (row !== null && (row.id.startsWith("turbo:") || OWN_PAGE.has(row.ask ?? "other"))) return <>
    {kicker(false)}
    <CardTitle item={item} />
    {row.line && <p className="so-open-x">{row.id.startsWith("turbo:") ? row.line : <WithCode text={answerOf(row.line)} />}</p>}
    <CardFacts item={item} />
    {row.action && <div className="k-acts"><KLinkButton label={row.action.label} href={row.action.href} /></div>}
  </>;
  if (row?.question) return <>{kicker(false)}<p className="so-open-of"><a className="k-link" href={row.href} data-work-open>{row.title}</a></p><Question key={row.question.id} onSettled={onSettled} item={item} onDone={onDone} /></>;
  if (row?.ask === "approve") return <HomeApproval row={row} secure={secure === true}
    header={full => <>{kicker(full)}<CardTitle item={item} /></>}
    preview={answerOf(item.detail) || answerOf(row.plan?.summary)} facts={<CardFacts item={item} />} onDone={onDone} onChanged={nudge} onSettled={(one, words) => onSettled(one.title, words)} />;
  return <TaskPanel item={item} kicker={kicker} onDone={onDone} onSettled={onSettled} />;
}

type Read = { phase: "reading" } | { phase: "shown"; workspace: BrowserWorkspace } | { phase: "unread" };

/** The selected task, read through its own page once the selection settles (a prefetch read: never minted). */
function useTaskRead(href: string): [Read, () => Promise<BrowserWorkspace | null | undefined>] {
  const [read, setRead] = useState<Read>({ phase: "reading" });
  const generation = useRef(0);
  useEffect(() => {
    const mine = ++generation.current;
    setRead({ phase: "reading" });
    const timer = window.setTimeout(() => {
      void selectionRead(href).then(workspace => { if (mine === generation.current) setRead(workspace === null || taskViewOf(workspace) === null ? { phase: "unread" } : { phase: "shown", workspace }); });
    }, SELECTION_SETTLE_MS);
    return () => { window.clearTimeout(timer); generation.current++; };
  }, [href]);
  const again = async () => {
    const mine = ++generation.current;
    if (read.phase === "unread") setRead({ phase: "reading" });
    const workspace = await selectionRead(href);
    if (mine !== generation.current) return undefined;
    setRead(workspace === null || taskViewOf(workspace) === null ? { phase: "unread" } : { phase: "shown", workspace });
    return workspace;
  };
  return [read, again];
}

/** The task's status in words: its headline and one sentence. */
function stateOf(view: BrowserTaskView): { headline: string; sentence: string } | null {
  const card = view.status;
  if (card == null) return null;
  return { headline: card.status.headline || card.label, sentence: card.status.sentence };
}

/** A task the person selected: the state, the outcome, the caveat and the one act, then the plan in one line. */
function TaskPanel({ item, kicker, onDone, onSettled }: { item: Item; kicker: (full: boolean, href?: string) => ReactNode; onDone: (id: string, words: string) => void; onSettled: (title: string, words: string) => void }) {
  const [read, again] = useTaskRead(item.href);
  if (read.phase === "reading") return <>{kicker(true)}<CardTitle item={item} />
    <p className="so-open-x so-home-reading">{answerOf(item.detail) || "Reading the task…"}</p>
    {item.home && <CardFacts item={item} />}</>;
  if (read.phase === "unread") return <>{kicker(false)}<CardTitle item={item} />
    <p className="so-open-x" role="status" data-work-unread>Couldn’t load this task.</p>
    {item.home && <CardFacts item={item} />}
    <div className="k-acts"><KButton label="Retry" onClick={() => void again()} />
      <KLinkButton label="Open the task" href={item.href} data-full-load="" /></div></>;
  const view = taskViewOf(read.workspace)!;
  // The list omits choices that need confirmation. Read those only for the selected decision.
  if (item.home?.ask === "answer" && item.home.confirmDecision !== undefined && !view.historical) {
    const block = view.lead?.find(one => one.key === "questions");
    const card = block?.key === "questions" && block.cards.find(one => item.home?.confirmDecision === one.id);
    if (card && !card.degraded && card.taskId === view.id && card.options.length && card.options.every(one => typeof one.reversible === "boolean")) {
      const question = { id: card.id, text: card.question, recap: card.recap, options: card.options };
      return <>{kicker(true)}<Question key={card.id} onSettled={onSettled} item={{ ...item, home: { ...item.home, question } }} onDone={onDone} /></>;
    }
  }
  const state = stateOf(view);
  const result = view.result?.current === true && view.historical == null ? view.result.selected : null;
  const outcome = answerOf(result?.panel?.outcome) || answerOf(result?.panel?.summary?.agentAccount?.conclusion)
    || answerOf(state?.sentence) || answerOf(item.detail) || answerOf(item.home?.line);
  const status = result?.panel?.status ?? view.status?.status ?? null;
  const facts = factsOf(item, status, view);
  const run = result?.build;
  const figures = result?.panel?.summary?.screenshots;
  const shots = figures?.length ? figures : result?.panel?.checks?.screenshots?.shown ?? [];
  const href = result && result.taskId === view.id && run != null ? `${item.href}?tab=result&run=${run}` : item.href;
  const changes = result?.panel?.tabs?.find(tab => tab.key === "changes")?.href;
  const listedRun = item.home?.ask === "review" && item.home.action ? searchOf(item.home.action.href).get("run") : null;
  // The list's diff and the task's decision must refer to the same build. Keep a lost reply's
  // recovery controls mounted until the original request is accounted for.
  if (listedRun && String(run) !== listedRun && pendingAct(item.id) === null) return <>
    {kicker(false)}<CardTitle item={item} status={null} />
    <p className="so-home-changed" role="status" data-work-changed>The result changed.</p>
    <div className="k-acts"><KLinkButton label="Review the latest result" href={href} data-full-load="" /></div>
  </>;
  // Every machine-reported failure, disagreement and limitation, before the act (plan criterion 5): nothing is cut.
  const caveats = caveatsOf(view).filter(line => line !== outcome);
  const checks = result?.checks ?? null;
  const live = view.work?.live === true;
  const act = result !== null
    ? <ResultDecision item={item} href={href} workspace={read.workspace} again={again} onDone={onDone} onSettled={onSettled} />
    : live ? <div className="k-acts"><KLinkButton label="Watch the work" href={`${item.href}?tab=activity`} data-work-watch="" /></div>
    : view.status?.action ? <div className="k-acts"><KLinkButton label={view.status.action.label} href={view.status.action.href} {...(read.workspace.sensitive ? { "data-full-load": "" } : {})} /></div>
    : null;
  const vitalsExtra: { label: string; value: ReactNode }[] = [];
  if (view.progress?.steps && view.progress.steps.length > 0) {
    const done = view.progress.steps.filter(one => one.state === "completed").length;
    vitalsExtra.push({ label: "Steps", value: `${done}/${view.progress.steps.length}` });
  }
  if (view.mergeReady != null && !view.scout) {
    const word = view.mergeReady.answer === "merged" ? "Merged" : view.mergeReady.answer === "yes" ? "Ready" : "Not yet";
    vitalsExtra.push({ label: "Merge", value: word });
  } else if (view.ship != null) {
    vitalsExtra.push({ label: `PR #${view.ship.pr}`, value: view.ship.summary });
  }
  return <div className="so-work-task" data-work-task={view.id}>
    {kicker(!result || resultSnapshotOf(read.workspace) !== null, changes ?? href)}
    <CardTitle item={item} title={view.title} status={status} facts={facts} />
    <FileOverlap line={view.activity?.now?.fileOverlap} />
    {!item.home && state && <p className="so-open-chip" data-work-state><KChip word={state.headline} tone={toneOf(view)} /><span>{view.waitsFor ? <LinkedWords words={view.waitsFor} /> : <WithCode text={state.sentence} />}</span></p>}
    {!item.home && <TaskVitals details={view.details} extra={vitalsExtra} className="so-work-vitals" dataAttr="data-work-vitals" />}
    {outcome && (item.home || result) && <p className="so-open-x" data-work-outcome>{outcome}</p>}
    {run != null && shots.length > 0 && <CardPictures key={run} run={run} shots={shots} />}
    {!item.home && view.progress?.line && view.progress.line !== state?.sentence && <p className="so-open-x" data-work-progress>{view.progress.line}</p>}
    {caveats.length > CAVEATS_SHOWN
      ? <KDisclose summary={`${caveats.length} things to know before you decide`} open><div className="so-work-caveats">{caveats.map(one => <p key={one} className="so-work-caveat" data-work-caveat>{one}</p>)}</div></KDisclose>
      : caveats.map(one => <p key={one} className="so-work-caveat" data-work-caveat>{one}</p>)}
    {!item.home && checks && <p className={`so-work-checks${checks.problem ? " is-problem" : ""}`} data-work-checks>{checks.detail}</p>}
    {/* What the agent says about its own work, and what a person said (one-workspace S5): before the act. */}
    {result !== null && <AgentReport report={result.agentReport} said={result.youSaid} selfCheck={result.selfCheck} />}
    {item.home && <CardFacts item={item} view={view} status={status} facts={facts} />}
    {run != null && result && <ResultProof key={run} task={result.taskId} run={run} />}
    {act !== null && <div className="so-work-act-dock" data-work-act-dock="">{act}</div>}
    {!item.home && view.plan?.lead && <section className="so-work-sec" aria-label="Plan"><h3 className="so-work-sec-h">Plan</h3><p className="so-open-x">{view.plan.lead}</p></section>}
    {!item.home && view.progress?.steps && view.progress.steps.length > 0 && <ol className="so-work-steps" aria-label="Steps">{view.progress.steps.map((step, at) =>
      <li key={at} data-step-state={step.state}>{step.title}</li>)}</ol>}
  </div>;
}

/** More than this many caveats sit in one disclosure, open, so the act stays near. */
const CAVEATS_SHOWN = 4;
/** What the result and the task say before anyone decides: the problem, the report's disagreements (each, with the
 * changed lines it concerns), every attention line, every limit on what was saved, and a failure's line. */
function caveatsOf(view: BrowserTaskView): string[] {
  const result = view.result?.current === true && view.historical == null ? view.result.selected : null;
  const mismatch = result?.mismatch ?? null;
  return [result?.problem ?? null, mismatch?.headline ?? null,
    ...(mismatch?.rows ?? []).map(row => [row.text, row.path === null ? null : `${row.path}${row.lines === null ? "" : `:${row.lines}`}`].filter(Boolean).join(" · ")),
    ...(result?.panel?.attention ?? []), ...(result?.panel?.limits ?? []), view.failure?.line ?? null]
    .filter((one, at, all): one is string => one !== null && one !== "" && all.indexOf(one) === at);
}

/** The chip's tone for a task's state: blue only running, green only finished, red only failed, ink for a wait. */
function toneOf(view: BrowserTaskView): "" | "needs" | "live" | "done" | "failed" {
  const tone = view.status?.tone;
  return tone === "live" ? "live" : tone === "done" ? "done" : tone === "problem" ? "failed" : tone === "attention" || tone === "ready" ? "needs" : "";
}

/** The result's acts as the panel pins them: everything a press needs and everything the person read, from one read. */
type ResultSnapshot = {
  taskId: string; run: number; revision: string;
  /** Accept (and finish): the task's complete route, the exact receipt read, and whether it also records the acceptance. */
  accept: { action: string; receipt: string; withAcceptance: boolean; label: string } | null;
  /** Send back: the run's comment route with the diff it is about and this read's request token. Only with no saved notes
   * waiting: notes the panel doesn't show are never sealed into a revision from here. */
  sendBack: { action: string; batch: string; source: string; request: string; buildNow: boolean } | null;
  /** Saved notes on this result that a Send back would carry: read and sent on the result's own page. */
  notesWaiting: number;
};

const RECEIPT = /^[0-9a-f]{16,128}$/;
const REQUEST = /^[0-9a-f]{32}$/;
/**
 * The result acts a read holds, or null. Accept is offered only where the result page itself would complete it in one
 * press: the current result, accepting is its one act and it is ready, no reason is asked, no check of the person's own
 * is open, and the page asks no password. The routes must be exactly this task's and this run's: a read never chooses
 * where a press posts.
 */
function resultSnapshotOf(workspace: BrowserWorkspace | null): ResultSnapshot | null {
  const view = taskViewOf(workspace);
  const loaded = view?.result ?? null;
  if (view === null || loaded === null || !loaded.current || view.historical != null || workspace!.sensitive) return null;
  const selected = loaded.selected;
  const run = selected.build;
  if (run === null || selected.taskId !== view.id) return null;
  const complete = selected.complete;
  const openChecks = (selected.panel?.youCheck?.items.length ?? 0) > 0;
  const acceptOk = complete !== null && complete.action === `/t/${encodeURIComponent(view.id)}/complete` && complete.run === run && RECEIPT.test(complete.receipt)
    && selected.acts.primary === "accept" && selected.decision?.ready === true && (complete.accept?.note ?? null) === null && !openChecks;
  const back = selected.panel?.sendBack ?? null;
  const notesWaiting = back === null || back.batch === "" ? 0 : back.batch.split(",").length;
  const sendOk = back != null && notesWaiting === 0 && back.action === `/r/${run}/comment` && REQUEST.test(back.request) && (selected.acts.primary === "request-changes" || selected.acts.secondary === "request-changes");
  if (!acceptOk && !sendOk) return null;
  return {
    taskId: view.id, run, revision: loaded.revision,
    accept: acceptOk ? { action: complete!.action, receipt: complete!.receipt, withAcceptance: complete!.accept != null, label: selected.decision?.label ?? "Accept" } : null,
    sendBack: sendOk ? { action: back!.action, batch: back!.batch, source: back!.source, request: back!.request, buildNow: back!.buildNow === true } : null,
    notesWaiting,
  };
}

/** Whether two snapshots are the same terms: the same task, run, result and routes (the request token may be fresh). */
function sameTerms(a: ResultSnapshot, b: ResultSnapshot | null): boolean {
  return b !== null && a.taskId === b.taskId && a.run === b.run && a.revision === b.revision
    && a.accept?.action === b.accept?.action && a.accept?.receipt === b.accept?.receipt && a.accept?.withAcceptance === b.accept?.withAcceptance && a.accept?.label === b.accept?.label
    && a.sendBack?.action === b.sendBack?.action && a.sendBack?.batch === b.sendBack?.batch && a.sendBack?.source === b.sendBack?.source && a.sendBack?.buildNow === b.sendBack?.buildNow
    && a.notesWaiting === b.notesWaiting;
}

type ActAnswer = { kind: "answer"; outcome: "done" | "refused"; words: string } | { kind: "elsewhere" } | { kind: "lost" };
/** One post asking for its answer in place (`x-toolroll-act: in-place`). Anything that is not exactly that answer is
 * "elsewhere" (the task page loads as a document); no answer at all is "lost". */
async function postAct(action: string, body: URLSearchParams): Promise<ActAnswer> {
  let response: Response;
  try {
    response = await fetch(action, { method: "POST", credentials: "same-origin", redirect: "manual", body,
      headers: keyed({ "x-toolroll-act": "in-place", accept: "application/json" }), signal: AbortSignal.timeout(ACT_TIMEOUT_MS) });
  } catch { return { kind: "lost" }; }
  if (response.type === "opaqueredirect" || response.redirected || !(response.headers.get("content-type") ?? "").includes("application/json")) return { kind: "elsewhere" };
  let data: unknown;
  try { data = await response.json(); } catch { return { kind: "lost" }; }
  const { outcome, words } = (data ?? {}) as { outcome?: unknown; words?: unknown };
  if ((outcome !== "done" && outcome !== "refused") || typeof words !== "string") return { kind: "elsewhere" };
  if (outcome === "done" && response.status !== 200) return { kind: "elsewhere" };
  return { kind: "answer", outcome, words };
}

const batchLabel = { accept: "Accept", retry: "Retry", archive: "Archive" };

async function batchItem(item: Item, kind: BatchItem["kind"]): Promise<BatchItem | null> {
  const { id, task: row } = item, tidy = row?.tidy;
  if (!row || !tidy || pendingAct(id) || tidy.action !== `/t/${encodeURIComponent(id)}/archive`) return null;
  const workspace = await selectionRead(row.href);
  const view = taskViewOf(workspace);
  if (!view?.archiveVersion || view.historical || view.version || view.archived || view.movedToRoadmap ||
      (view.moveToRoadmap?.taskId ?? view.id) !== id) return null;
  const task = view.id;
  const base = { id, title: view.title, kind, revision: view.archiveVersion };
  const headline = view.status?.status.headline ?? view.statusCard?.statusCard?.label;
  if (kind === "archive") return { ...base, task, action: tidy.action, fields: { version: view.archiveVersion }, summary: headline ?? "" };
  if (workspace?.sensitive) return null;
  if (kind === "retry") {
    const retry = view.retry, pins = retry?.pins;
    if (!pins || !retry || view.recheckStopped || view.rebuild || view.status?.status.headline !== "Failed" ||
        !/^[a-f0-9]{32}$/.test(pins.digest) || !/^[1-9][0-9]{0,14}$/.test(String(pins.run)) || retry.action !== `/t/${encodeURIComponent(task)}/requeue`) return null;
    const context = (retry.note ?? view.failure?.suggestion ?? "").trim();
    return { ...base, task, action: retry.action, fields: { run: String(pins.run), digest: pins.digest, context },
      summary: view.failure?.line ?? view.status?.status.sentence ?? "Build failed." };
  }
  const result = resultSnapshotOf(workspace);
  if (!result?.accept || result.notesWaiting || caveatsOf(view).length || view.result?.selected.checks?.problem ||
      String(result.run) !== searchOf(item.home?.action?.href ?? "").get("run")) return null;
  const fields: Record<string, string> = { run: String(result.run), receipt: result.accept.receipt };
  if (result.accept.withAcceptance) fields.accept = "1";
  const panel = view.result?.selected.panel;
  const summary = [panel?.outcome || panel?.summary?.agentAccount?.conclusion || view.status?.status.sentence, view.result?.selected.checks?.detail || headline].filter(Boolean).join(" ");
  return { ...base, task, action: result.accept.action, fields, summary, revision: JSON.stringify([view.archiveVersion, result.revision, result.accept.label, result.sendBack && { ...result.sendBack, request: null }]) };
}

function BatchReview({ items, kind, trigger, onClose, onFinish }: {
  items: Item[]; kind: BatchItem["kind"]; trigger: HTMLElement; onClose: () => void;
  onFinish: (result: Awaited<ReturnType<typeof applyBatch>>) => void;
}) {
  const csrf = useContext(FormToken);
  const [preview, show] = useState<(BatchItem | null)[] | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const pressing = useRef(false);
  useEffect(() => {
    let current = true;
    active.current = true;
    void (async () => {
      const rows = [];
      for (const item of items) {
        if (!current) return;
        rows.push(await batchItem(item, kind));
      }
      if (current) show(rows);
    })();
    return () => { current = false; active.current = false; };
  }, [items, kind]);
  const [armed, arm] = useState(kind !== "accept");
  useEffect(() => {
    if (!preview || kind !== "accept") return;
    const timer = window.setTimeout(() => arm(true), REDRAW_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [preview, kind]);
  const allowed = preview?.filter((one): one is BatchItem => one !== null) ?? [];
  const confirm = async () => {
    if (!armed || pressing.current || allowed.length !== items.length) return;
    pressing.current = true;
    setBusy(true);
    const latest = (await selectionRead(window.location.pathname + window.location.search))?.view;
    const result = await applyBatch(allowed, async one => {
      const item = items.find(row => row.id === one.id)!;
      const row = latest?.kind === "work" ? latest.list.rows.find(row => row.id === one.id) : null;
      if (!active.current || !row || !batchEligible(row) || row.tidy?.action !== item.task?.tidy?.action ||
          row.need?.ask !== item.home?.ask || row.chip !== item.task?.chip || row.need?.action?.href !== item.home?.action?.href) return null;
      return batchItem(item, kind);
    }, async one => {
      if (!active.current) return "Review closed.";
      if (pendingAct(one.id)) return "Check the task before trying again.";
      const identity: PendingAct = { task: one.id, run: Number(one.fields["run"]), action: one.action,
        act: "accept", fields: Object.entries(one.fields), state: "in-flight" };
      if (kind === "accept") setPendingAct(one.id, identity);
      const reply = await postAct(one.action, new URLSearchParams({ ...one.fields, csrf }));
      if (kind === "accept") setPendingAct(one.id, reply.kind === "lost" ? { ...identity, state: "unconfirmed" } : null);
      if (reply.kind !== "answer") return "Couldn’t confirm the change. Open the task to check.";
      return reply.outcome === "done" ? null : reply.words;
    });
    onFinish(result);
  };
  return <KOverlay kind="sheet" title={`Review before you ${kind}`} trigger={trigger} onClose={onClose}>
    <div className="so-work-batch">
      {preview === null ? <p role="status">Checking tasks…</p> : <>
        <ul>{items.map((item, index) => {
          const one = preview[index];
          return <li key={item.id}><a className="k-link" href={kind === "accept" ? item.home?.action?.href ?? item.href : item.href}>{one?.title ?? item.title}</a>
            {one && <><div>{one.task}{one.fields["run"] && ` · Build #${one.fields["run"]}`}</div>{one.summary}
              {one.fields["context"] && <p>Sent with retry · {one.fields["context"]}</p>}</>}
            {!one && <KNotice>Open this task to review it separately.</KNotice>}
          </li>;
        })}</ul>
        {allowed.length === items.length && <KButton variant="primary" label={`${batchLabel[kind]} ${items.length} task${items.length === 1 ? "" : "s"}`}
          disabled={busy || !armed} busy={busy ? "Working…" : false} onClick={() => void confirm()} />}
      </>}
    </div>
  </KOverlay>;
}

/**
 * Accept and Send back for the selected task's current result, in place. The snapshot on screen is pinned; a press reads
 * the task again and compares task, run, result and routes (anything moved posts nothing and draws the new terms, held
 * for a moment); the post carries exactly the pinned terms (the receipt read, or the saved notes and diff it seals with
 * the fresh read's request token) and never a password. A press whose selection moved on says its outcome above the
 * list, against its own task.
 */
function ResultDecision({ item, href, workspace, again, onDone, onSettled }: { item: Item; href: string; workspace: BrowserWorkspace; again: () => Promise<BrowserWorkspace | null | undefined>;
  onDone: (id: string, words: string) => void; onSettled: (title: string, words: string) => void }) {
  const csrf = useContext(FormToken);
  const [snapshot, setSnapshot] = useState<ResultSnapshot | null>(() => resultSnapshotOf(workspace));
  const pinned = useRef(snapshot);
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  const [busy, setBusy] = useState<null | "accepting" | "sending" | "checking">(null);
  const [said, setSaid] = useState<{ tone: "refused" | "words"; text: string } | null>(null);
  const [changed, setChanged] = useState(false);
  const drafts = useContext(FeedbackDrafts);
  const draftKey = JSON.stringify([draftSession(csrf), workspace.user, snapshot?.taskId, snapshot?.run, snapshot?.revision, snapshot?.sendBack?.source]);
  const [note, setNote] = useState(() => drafts?.get(draftKey) ?? "");
  useLayoutEffect(() => setNote(drafts?.get(draftKey) ?? ""), [draftKey, drafts]);
  // A press still on its way, or whose answer was lost: kept for this task outside the panel (pendingActs), so leaving and
  // coming back never offers a second press while the first may have been kept.
  const pending = usePendingAct(item.id);
  const pressing = useRef(false);
  const alive = useRef(true);
  const holdTimer = useRef<number | undefined>(undefined);
  const pane = useRef<HTMLDivElement>(null);
  const redraw = (next: ResultSnapshot | null) => {
    pinned.current = next; setSnapshot(next);
    armedRef.current = false; setArmed(false);
    window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => { armedRef.current = true; setArmed(true); }, REDRAW_HOLD_MS);
  };
  useEffect(() => {
    redraw(resultSnapshotOf(workspace));
    // A lost Accept this read shows kept (that run's result, complete) is done, whichever panel sent it.
    const held = pendingAct(item.id);
    if (held !== null && held.state === "unconfirmed" && held.act === "accept" && acceptedHere(workspace, { taskId: held.task, run: held.run })) {
      setPendingAct(item.id, null);
      onDone(item.id, "Accepted. The task is complete.");
    }
  }, [workspace]);
  useEffect(() => () => { alive.current = false; window.clearTimeout(holdTimer.current); }, []);
  // Work never shows a password field: one found takes the acts off.
  useLayoutEffect(() => { if (pane.current?.querySelector('input[type="password"]') && pinned.current !== null) { pinned.current = null; setSnapshot(null); } });

  const press = async (kind: "accept" | "send") => {
    const shown = pinned.current;
    if (pressing.current || pendingAct(item.id) !== null || !armedRef.current || shown === null || (kind === "accept" ? shown.accept === null : shown.sendBack === null || note.trim() === "")) return;
    pressing.current = true;
    setBusy(kind === "accept" ? "accepting" : "sending"); setSaid(null);
    const finish = () => { pressing.current = false; if (alive.current) setBusy(null); };
    // 1. Read the task again (never minted) and compare the terms on screen with what it says now.
    const latestRead = await again();
    if (!alive.current) { pressing.current = false; return; }
    const latest = latestRead == null ? null : resultSnapshotOf(latestRead);
    if (latestRead === null) { finish(); setSaid({ tone: "refused", text: "Couldn’t read the result just now. Nothing changed." }); return; }
    if (latestRead === undefined) { pressing.current = false; return; }
    if (!sameTerms(shown, latest) || (kind === "accept" ? latest!.accept === null : latest!.sendBack === null)) {
      // A changed result is never decided by the press that found it: nothing is posted, the new terms are drawn.
      finish(); setChanged(true); redraw(latest); return;
    }
    // 2. Post exactly the pinned terms, asking for the answer in place; never a password.
    const body = new URLSearchParams({ csrf });
    if (kind === "accept") {
      body.set("receipt", shown.accept!.receipt); body.set("run", String(shown.run));
      if (shown.accept!.withAcceptance) body.set("accept", "1");
    } else {
      body.set("approve", shown.sendBack!.buildNow ? "1" : "0"); body.set("intent", "revise"); body.set("batch", shown.sendBack!.batch); body.set("source", shown.sendBack!.source);
      body.set("request", latest!.sendBack!.request); body.set("note", note.trim());
    }
    const action = kind === "accept" ? shown.accept!.action : shown.sendBack!.action;
    // The act's identity is kept outside this panel until its answer is in (or for good, when the answer is lost).
    const identity: PendingAct = { task: item.id, run: shown.run, act: kind, action, fields: [...body].filter(([key]) => key !== "csrf"), state: "in-flight" };
    setPendingAct(item.id, identity);
    const answer = await postAct(action, body);
    if (answer.kind === "answer" && answer.outcome === "done") drafts?.delete(draftKey);
    setPendingAct(item.id, answer.kind === "lost" ? { ...identity, state: "unconfirmed" } : null);
    // The selection moved while the answer was on its way: this panel is gone. Say what became of it, for its own task.
    if (!alive.current) {
      onSettled(item.title, answer.kind === "answer" ? answer.outcome === "refused" ? `${sentence(answer.words)} Nothing changed.` : sentence(answer.words)
        : "No answer came back. Open the task to see where it stands.");
      nudge(); return;
    }
    if (answer.kind === "elsewhere") { window.location.assign(item.href); return; }
    if (answer.kind === "answer" && answer.outcome === "done") { onDone(item.id, sentence(answer.words)); return; }
    if (answer.kind === "answer") {
      setSaid({ tone: "refused", text: `${sentence(answer.words)} Nothing changed.` });
      setBusy("checking");
      if (await again() !== undefined) finish();
      return;
    }
    // No answer: it may have been kept before the answer was lost. Read the task again: only a durable, specific sign of
    // this very act counts as done (this run's result, complete). Anything else is said as unconfirmed, and the panel
    // takes no further press until the person has looked at the task.
    setBusy("checking");
    const after = await again();
    if (after === undefined || !alive.current) { pressing.current = false; return; }
    if (kind === "accept" && acceptedHere(after, shown)) { setPendingAct(item.id, null); onDone(item.id, "Accepted. The task is complete."); return; }
    finish();
  };

  /** Send it again: the very same request (its token, note, notes and diff), so the server's own replay rule answers
   * with the revision the first one filed, if it was filed; never a second one. A person's press only. */
  const replay = async () => {
    const held = pendingAct(item.id);
    if (pressing.current || held === null || held.state !== "unconfirmed" || held.act !== "send") return;
    pressing.current = true;
    setBusy("sending"); setSaid(null);
    setPendingAct(item.id, { ...held, state: "in-flight" });
    const answer = await postAct(held.action, new URLSearchParams([["csrf", csrf], ...held.fields]));
    if (answer.kind === "answer" && answer.outcome === "done") drafts?.delete(draftKey);
    setPendingAct(item.id, answer.kind === "lost" ? { ...held, state: "unconfirmed" } : null);
    if (!alive.current) { pressing.current = false; return; }
    pressing.current = false; setBusy(null);
    if (answer.kind === "elsewhere") { window.location.assign(item.href); return; }
    if (answer.kind === "answer" && answer.outcome === "done") { onDone(item.id, sentence(answer.words)); return; }
    if (answer.kind === "answer") { setSaid({ tone: "refused", text: `${sentence(answer.words)} Nothing changed.` }); void again(); }
  };

  if (pending !== null && !pressing.current && pending.state === "in-flight") return <div className="so-work-decide" ref={pane} data-work-decide="in-flight">
    <p className="so-home-said" role="status" data-work-said-act="in-flight">{pending.act === "accept" ? "Accepting…" : "Sending back…"} Wait for the answer.</p>
  </div>;
  if (pending !== null && pending.state === "unconfirmed") return <div className="so-work-decide" ref={pane} data-work-decide="unconfirmed">
    <p className="so-home-said" role="status" data-work-said-act="unconfirmed">We couldn’t confirm this. Check the task before doing anything else.</p>
    {said && <p className="so-home-said is-refused" role="status">{said.text}</p>}
    <div className="k-acts">
      {pending.act === "send" && <KButton variant="primary" label="Send it again" busy={busy === "sending" ? "Sending…" : false} data-work-replay=""
        onClick={event => { if (pressedByPerson(event)) void replay(); }} />}
      <KLinkButton label="Check the task" href={item.href} data-full-load="" data-work-check=""
        onClick={() => setPendingAct(item.id, null)} />
    </div>
  </div>;
  const task = taskViewOf(workspace)!;
  const result = task.result!.selected;
  const check = result.panel?.status?.check ?? task.status?.status.check;
  const offer = result.runChecks ?? (check === "failed" ? task.runChecks : null);
  const checks = !workspace.sensitive && offer && result.taskId === task.id && result.build !== null &&
    offer.action === `/r/${result.build}/checks` && snapshot?.accept == null && busy === null
    ? <PostForm action={offer.action}>
        <input type="hidden" name="level" value={offer.level} />
        <input type="hidden" name="return" value={offer.returnTo} />
        <KButton variant="primary" type="submit" label={check === "failed" ? "Retry checks" : verbs.runChecks} />
      </PostForm> : null;
  const revising = snapshot?.sendBack != null && note.trim() !== "";
  if (snapshot === null) return <div className="k-acts" ref={pane}>{checks}
    <KLinkButton label="Review the result" href={href} data-full-load="" data-work-review="" /></div>;
  return <div className="so-work-decide" ref={pane} data-work-decide={snapshot.accept !== null ? "accept" : "send-back"}>
    {changed && <p className="so-home-changed" role="status" data-work-changed>The result changed. Read it again.</p>}
    {snapshot.notesWaiting > 0 && <div className="so-work-notes" data-work-notes-waiting={snapshot.notesWaiting}>
      <p className="so-open-x">{snapshot.notesWaiting === 1 ? "1 saved note waits" : `${snapshot.notesWaiting} saved notes wait`} to go with a send back. Read them on the result first.</p>
      <div className="k-acts"><KLinkButton label="Review and send back" href={`${href}#request-changes`} data-work-review-send="" /></div>
    </div>}
    {snapshot.sendBack !== null && <form className="so-work-send" onSubmit={event => { event.preventDefault(); void press("send"); }} data-work-send-back="">
      <KField label="What should change?">{({ id }) => <KTextarea id={id} rows={1} value={note} disabled={busy !== null}
        onChange={event => { setNote(event.target.value); drafts?.set(draftKey, event.target.value); }} />}</KField>
      <KButton type="submit" variant={!revising && (snapshot.accept || checks) ? "tinted" : "primary"} busy={busy === "sending" ? "Sending…" : false}
        label={snapshot.sendBack.buildNow ? "Send back and build" : verbs.sendBack}
        aria-disabled={!armed || busy !== null ? true : undefined} disabled={!note.trim() || busy !== null} />
    </form>}
    {checks}
    {snapshot.accept !== null && <KButton variant={revising ? "ghost" : "primary"} label={snapshot.accept.label === "Accept" ? "Accept result" : snapshot.accept.label}
      busy={busy === "accepting" ? "Accepting…" : busy === "checking" ? "Checking…" : false}
      aria-disabled={!armed || busy !== null ? true : undefined} data-work-accept="" onClick={event => { if (pressedByPerson(event)) void press("accept"); }} />}
    {said && <p className={`so-home-said${said.tone === "refused" ? " is-refused" : ""}`} role="status" data-work-said-act={said.tone}>{said.text}</p>}
  </div>;
}

/** Whether a read shows this very accept kept: the pinned run's result is the task's current one, and the task is
 * complete. A permission change (no read), a newer result or acts that merely went away are not that. */
function acceptedHere(workspace: BrowserWorkspace | null, shown: Pick<ResultSnapshot, "taskId" | "run">): boolean {
  const view = taskViewOf(workspace);
  if (view === null || view.id !== shown.taskId || view.result?.current !== true || view.historical != null) return false;
  return view.result.selected.build === shown.run && view.status?.status.headline === "Complete";
}

/** An act sent from Work's panel, by its task: the run, the act, the route and exactly the fields it posted (its request
 * token among them; never the form token). `in-flight` until its answer is in; `unconfirmed` for good when the answer
 * was lost, until the person checks the task or the act is resolved (a replay of the same request, or a read that shows
 * it kept). Kept for the page's life, and in this tab's storage across a reload. */
type PendingAct = { task: string; run: number; act: "accept" | "send"; action: string; fields: [string, string][]; state: "in-flight" | "unconfirmed" };
const PENDING_KEY = "toolroll.work.pending";
const pendingActs = new Map<string, PendingAct>();
const pendingListeners = new Set<() => void>();
let pendingLoaded = false;
function loadPending(): void {
  if (pendingLoaded) return;
  pendingLoaded = true;
  try {
    const raw: unknown = JSON.parse(window.sessionStorage.getItem(PENDING_KEY) ?? "[]");
    if (!Array.isArray(raw)) return;
    for (const one of raw as PendingAct[]) {
      if (one === null || typeof one !== "object" || typeof one.task !== "string" || !Number.isSafeInteger(one.run) || (one.act !== "accept" && one.act !== "send")
        || typeof one.action !== "string" || !one.action.startsWith("/") || !Array.isArray(one.fields)) continue;
      // Stored, no answer can still arrive in this document: whatever it was, it is unconfirmed now.
      pendingActs.set(one.task, { ...one, state: "unconfirmed" });
    }
  } catch { /* nothing kept: this document's own map is all there is */ }
}
/** The act this tab has pending for a task, or null. */
function pendingAct(task: string): PendingAct | null {
  loadPending();
  return pendingActs.get(task) ?? null;
}
function setPendingAct(task: string, act: PendingAct | null): void {
  loadPending();
  if (act === null) pendingActs.delete(task); else pendingActs.set(task, act);
  try { window.sessionStorage.setItem(PENDING_KEY, JSON.stringify([...pendingActs.values()])); } catch { /* kept in memory, for this document */ }
  for (const listener of [...pendingListeners]) listener();
}
/** TESTS ONLY: forget every pending act (a test's document is not a new one). */
export function forgetPendingActs(): void { pendingActs.clear(); pendingLoaded = false; try { window.sessionStorage.removeItem(PENDING_KEY); } catch { /* none */ } }
function usePendingAct(task: string): PendingAct | null {
  // This tab's acts are read once the page has hydrated: the server has none, and keeps none between requests.
  const [read] = useBrowserState(() => false, () => true);
  const [, render] = useState(0);
  useEffect(() => {
    const listener = () => render(n => n + 1);
    pendingListeners.add(listener);
    return () => { pendingListeners.delete(listener); };
  }, []);
  return read && !ON_SERVER ? pendingAct(task) : null;
}
