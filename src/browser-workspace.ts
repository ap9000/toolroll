/** The browser consumes this contract with a type-only import. All HTML is
 * produced by the existing trusted server renderers, never by a model-supplied
 * fragment. These projections do not authenticate, mutate or grant authority. */
import { DISPLAY_STATES as DISPLAY_ORDER, type DisplayState, type StateCounts } from './agent-state-words.js';
import type { TeamSnapshot } from './team-contract.js';
import type { RunActivity } from './activity-line.js';
import type { LeadWork } from './lead-work-read.js';
import type { AssignmentSnapshot } from './assignment.js';
import { browserCrewFromIndex } from './browser-crew.js';
export { browserCrewFromIndex, browserWorkActionHref } from './browser-crew.js';
import type { Store } from './store.js';
import type { WorkSummaryAccess } from './work-summary.js';
import { workIndexPage } from './work-index.js';
import type { StatusTone, StepRow } from './workspace-projection.js';
import type { PageWork } from './page-work-contract.js';
import type { Ask, AskChip } from './needs-you.js';
import type { WorkIndexGroup } from './work-index.js';
import type { AssignmentCard } from './assignment-presentation.js';
import type { TaskStatus } from './task-status.js';
import type { AcceptLabel, ResultActFacts, ResultActs } from './result-acts.js';
import type { FirstRunStep, FirstTaskSuggestion, JourneyStep } from './first-run.js';
import type { BrowserFirstRunAgentsSummary } from './first-run-detect.js';
import type { SettingsBrowserView } from './browser/views/settings-types.js';
import type { ExtraBrowserView } from './browser/views/extra-types.js';
import { LIBRARY_LABEL, type LibraryView, type LibraryItemView } from "./contracts/library-types.js";
import type { RoadmapBoardRead, RoadmapItemDetailRead } from './roadmap-types.js';

export type BrowserProject = { name: string; path: string; href: string; knowledgeHref: string };
/** A project's state for one person (agent-state.ts): the strongest of its counts, the counts, and its tasks with
 * something live, asking, failed or unread (strongest first, `more` beyond those shown). `path` null: work with no
 * project yet. */
export type BrowserProjectState = { path: string | null; name: string; href: string; state: DisplayState; counts: StateCounts;
  tasks: BrowserRailTask[]; more: number;
  /** Everything here that needs this person, as opaque keys (one per obligation and version: the chime's subjects),
   * with the task and agent each is about so a tab already showing one stays quiet. */
  asks: BrowserAsk[];
  /** The projects folded together to keep a snapshot inside one live frame: their counts summed, `more` of them. */
  others?: true;
  /** The Tasks list's own Needs-you count for this project (the rail's figure and a project-scoped badge's), which
   * the state counts above need not equal; absent on a folded entry. */
  needsYou?: number };

/** The most a summary snapshot may take in UTF-8 bytes, as the summary room sends it (JSON inside JSON, plus the
 * frame's envelope), well inside one live frame (live-bus.ts STREAM_LIMIT_BYTES). */
export const SUMMARY_BUDGET = 24_000;
/** The frame around a snapshot: its event line, room, revision and the JSON around `at`. Generous on purpose. */
const SUMMARY_ENVELOPE_BYTES = 512;
const utf8 = new TextEncoder();
/** A snapshot's size on the wire: UTF-8 bytes of the JSON string the frame carries, plus its envelope. */
function summaryFrameBytes(value: unknown): number {
  return utf8.encode(JSON.stringify({ at: JSON.stringify(value) })).length + SUMMARY_ENVELOPE_BYTES;
}
const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/**
 * A summary snapshot that fits one live frame, with every count kept: long words are clipped, then rail tasks become
 * `more` (from the project listing most), then the quietest projects fold into one `others` entry with their counts
 * summed. Nothing is dropped silently: whatever is not listed is counted.
 */
export function boundProjectSummary(rows: readonly BrowserProjectState[], budget = SUMMARY_BUDGET): BrowserProjectState[] {
  // JSON array members are escaped independently. Subtract their encoded bytes and a comma when
  // another member remains. The two outer quotes are not part of the member inside the frame.
  const memberBytes = (value: unknown) => utf8.encode(JSON.stringify(JSON.stringify(value))).length - 2;
  const out = rows.map(one => ({ ...one, name: clip(one.name, 80), tasks: one.tasks.map(task => ({ ...task, title: clip(task.title, 120), line: clip(task.line, 120) })) }));
  let bytes = summaryFrameBytes(out);
  while (bytes > budget) {
    const fullest = out.reduce((best, one, index) => one.tasks.length > (out[best]?.tasks.length ?? -1) ? index : best, -1);
    if (fullest === -1 || out[fullest]!.tasks.length === 0) break;
    const one = out[fullest]!;
    bytes -= memberBytes(one.tasks.pop()) + Number(one.tasks.length > 0);
    bytes += String(one.more + 1).length - String(one.more).length;
    one.more++;
  }
  if (bytes <= budget) return out;
  // Fold the quietest projects (weakest state last in the list) into one entry until it fits.
  const strength = (one: BrowserProjectState) => DISPLAY_ORDER.indexOf(one.state);
  const order = out.map((one, index) => ({ one, index })).sort((a, b) => strength(b.one) - strength(a.one) || b.index - a.index);
  const folded = new Set<number>();
  const counts = Object.fromEntries(DISPLAY_ORDER.map(key => [key, 0])) as StateCounts;
  const asks: BrowserAsk[] = [];
  let others: BrowserProjectState | undefined, priorBytes = 0, askBytes = 0;
  for (const { one, index } of order) {
    if (bytes <= budget) break;
    // The first folded project is replaced. Each subsequent one also removes a separator.
    bytes -= memberBytes(one) + priorBytes + Number(folded.size > 0);
    folded.add(index);
    for (const key of DISPLAY_ORDER) counts[key] += one.counts[key];
    for (const ask of one.asks) {
      askBytes += memberBytes(ask) + Number(asks.length > 0);
      asks.push(ask);
    }
    const state = DISPLAY_ORDER.find(key => key !== 'idle' && counts[key] > 0) ?? 'idle';
    others = { path: null, name: `${folded.size} more ${folded.size === 1 ? 'project' : 'projects'}`, href: '/projects', state, counts, tasks: [], more: folded.size, others: true, asks: [] };
    priorBytes = memberBytes(others) + askBytes;
    bytes += priorBytes;
  }
  const assembled: BrowserProjectState[] = out.filter((_, index) => !folded.has(index));
  if (others) assembled.push({ ...others, asks });
  // Still too large: every project has folded. Only their chimes can be lost.
  while (bytes > budget && asks.length) bytes -= memberBytes(asks.pop()) + Number(asks.length > 0);
  return assembled;
}
/** One thing that needs this person, as the chime knows it: an opaque key (never words), and what it is about. */
export type BrowserAsk = { key: string; task: string | null; run: number | null;
  /** When it last changed (ISO): one older than the chime's memory reaches back is never news. */
  at: string };
/** One task on the rail: its state, and its agent's last act when one is at work (else the state's words). */
export type BrowserRailTask = { id: string; title: string; href: string; state: DisplayState; line: string };
/** count: tasks waiting on a person, shown beside Tasks when above zero. */
export type BrowserNavigationItem = { label: string; href: string; active: boolean; count?: number;
  /** What the count covers, said aloud and on hover: "3 need you in shop". */
  countLabel?: string };

/** The Tasks badge's words: the count and the projects it covers
 * ("3 need you in shop", "1 needs you across all your projects"). */
export function needsYouLabelOf(count: number, projectName: string | null, saturated = false): string {
  const where = projectName === null ? 'across all your projects' : `in ${projectName}`;
  return `${count}${saturated ? '+' : ''} ${count === 1 && !saturated ? 'needs' : 'need'} you ${where}`;
}
export type BrowserChatLink = { kind: 'project' | 'task'; title: string; href: string; at: string | null; active: boolean };
export type BrowserCrewItem = {
  id: string; title: string; project: string | null;
  state: AssignmentSnapshot['state']; label: string; tone: StatusTone;
  href: string; resultHref: string | null; action: { label: string; href: string } | null;
  /** When the task family last changed (the index's own sort time), shown as the row's age. */
  updatedAt: string;
  /** The server's status detail, when Waiting, Failed or Needs you adds to its badge. */
  detail?: string;
  /** "<name> is on it.": the person's own lead took it on, by the name they gave it. */
  lead?: string;
  /** A running task: what its agent did last, and when. */
  activity?: RunActivity;
};
export type BrowserReplyInline =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'link'; label: string; url: string };

export type BrowserReplyBlock =
  | { kind: 'paragraph'; lines: BrowserReplyInline[][] }
  | { kind: 'list'; ordered: boolean; items: { value?: number; pieces: BrowserReplyInline[] }[] }
  | { kind: 'code'; lang: string; code: string }
  | { kind: 'steer'; path: string; line: string; removed: boolean; run: string; code: string; comment: string }
  | { kind: 'queued'; messageId: number; move?: { order: number[]; task: string | null; project: string | null }; status: 'queued' | 'starting' | 'cancelled' | 'failed' | 'uncertain'; detail: string; removeAction: string | null; returnTo: string | null }
  | { kind: 'ask'; turn: number; question: string; options: string[]; open: boolean; stale: boolean; composerId: string; task: string | null; project: string | null };

export type BrowserMessage = {
  pageRefs?: import("./contracts/engine-api.js").LeadPageRef[];

  updateTitle?: string;
  earlierUpdate?: boolean;
  automatic?: boolean;
  id: number; role: 'operator' | 'assistant'; text: string; blocks: BrowserReplyBlock[];
  activity: string | null; createdAt: string;
  /** What the lead said and did before this answer (lead-work.ts); absent on older messages. */
  work?: LeadWork;
  /** The cards produced in this turn, rendered directly in place. */
  cards: BrowserActionCard[];
};

export type BrowserCoordinatorProposal = {
  card: BrowserActionCard;
  state: string;
  byName: string;
  byAgo: string;
  inert: boolean;
  returnTo: string | null;
};

export type BrowserCatchUpBrief = {
  brief: {
    groups: {
      title: string;
      entries: {
        rootId: string;
        title: string;
        state: string;
        fileOverlap?: string;
        chipWords: string | null;
        detail: string | null;
        nextAction: { label: string; href: string } | null;
      }[];
    }[];
    seeAll: boolean;
  } | null;
  coordinatorProposals: BrowserCoordinatorProposal[];
};

export type BrowserChatControls = {
  returnTo: string;
  provider: string;
  model: string;
  subscription: boolean;
  turnsToday: number;
  dailyTurns: number;
  spentWords: string;
  ceilingWords: string;
  weeklySpentWords: string;
  weeklyCeilingWords: string;
  startedAt: string | null;
  follow: { enabled: boolean; detail: string } | null;
  recentTurns: { id: number; state: string; failureReason: string | null; costWords: string }[];
};
/** One inline span inside a proposal or action card body. */
export type BrowserCardSpan =
  | string
  | { kind: 'mono'; text: string }
  | { kind: 'link'; label: string; href: string }
  | { kind: 'br' };

/** One structured block inside a proposal or data card body. */
export type BrowserCardBlock =
  | { kind: 'heading'; parts: BrowserCardSpan[] }
  | { kind: 'p'; parts: BrowserCardSpan[]; className?: string; wrap?: boolean }
  | { kind: 'facts'; rows: { label: string; value: BrowserCardSpan[] }[] }
  | { kind: 'review-notes'; items: { image?: { run: number; artifact: number }; path?: string; line?: number | null; note: string }[] }
  | { kind: 'answer-options'; missing?: boolean; options: { id: string; label: string; picked: boolean; irreversible: boolean; recommended: boolean; consequence: string }[] }
  | { kind: 'rationale'; label: string; rationale: string }
  | { kind: 'chat-card'; card: import('./contracts/chat-card.js').ChatCard };

/** A card the lead proposed: what it would do and the one act it offers. Confirming posts to the card's own door. */
export type BrowserActionCard = {
  workflow?: boolean;
  taskHeadline?: string;
  /** The Lead's own crew change, shown as one quiet line. */
  crew?: { board: number; on?: boolean; task?: string; stopped?: true };
  /** What the Lead told, asked or stopped (lead-sent.ts). */
  sent?: import('./contracts/engine-api.js').LeadChatCard['sent'];
  id: number; kind: string; label: string;
  state: 'drafting' | 'pending' | 'confirming' | 'confirmed' | 'refused' | 'dismissed' | 'expired';
  body: BrowserCardBlock[];
  said: string | null;
  links: BrowserLink[];
  primary: { kind: 'confirm'; label: string; irreversible: boolean; native: boolean } | { kind: 'link'; label: string; href: string } | null;
  dismissable: boolean;
  note: string | null;
  /** A Toolroll card: `body` is its data, and it confirms nothing. */
  data?: true;
};
export type BrowserThreadExtra = Exclude<import('./contracts/engine-api.js').ChatThreadItem, { kind: 'message' }>;
export type BrowserConversation = {
  consultations?: import("./contracts/lead-consultation.js").LeadConsultation[] | null;

  blocked?: { reason: string; href?: string; label?: string };
  sessionId: number; user: string; version: string; messages: BrowserMessage[];
  pendingTurnId: number | null; requestId: string; maxChars: number;
  taskId: string | null; resultRunId: number | null;
  /** A project's own thread (v77); absent or null for the lead conversation or a task. */
  project?: string | null;
  /** The lead thread a change in reachable projects replaced (mate arc ruling 9): shown above a divider, read only. */
  previous?: { messages: BrowserMessage[] } | null;
  /** How the last reply failed, from its saved turn (docs/plans/responsive-chat.md §3.4); absent or null otherwise. */
  failure?: string | null;
  /** Chat v2 (V2-A2): the thread's key for GET /engine/chat/thread/<key>, null before the first message opens one. */
  threadKey?: string | null;
  /** A task or project keeps its alias across conversations. Live updates name the current one by id. */
  threadId?: number;
  /** Where this person has read to in that thread (the unread hairline sits after it); null when never marked. */
  readMark?: { key: string; at: string } | null;
  /** Cursor for "Show earlier" (`GET /engine/chat/thread/<key>?before=`), null at the start of the thread. */
  older?: string | null;
  /** Non-message timeline items in this window (asides, pins, decisions), admitted by the same rules as chat-thread.ts. */
  extras?: BrowserThreadExtra[];
  /** An earlier conversation shown read only (`/chat?past=<id>`): when it ended and where the current one is. */
  past?: { id: number; title: string; endedAt: string; current: string } | null;
  /** This person's earlier conversations, newest first, each opening read only. */
  earlier?: BrowserEarlierConversation[];
};
export type BrowserEarlierConversation = { id: number; title: string; place: string | null; at: string; href: string };
/** A page rebuilt as React components (shadcn/ui). The server still renders
 * its HTML as the no-JavaScript fallback; forms post to the same routes. */
type BrowserLink = { label: string; href: string };
export type BrowserTasksView = {
  kind: 'tasks';
  /** List (rows under group headings) or Board (the same index as columns). */
  layout: 'list' | 'board';
  /** What waits on a person, newest or oldest raised first (the server sorted and paged it so; absent: newest). */
  order?: 'newest' | 'oldest';
  /** The status filters (All, Needs you, Running, Queued, Finished), as addresses with their counts. */
  tabs: (BrowserLink & { key?: string; count: number; active: boolean })[];
  /** The project filter: All and each project in view (null with one project). */
  projects?: { key: string; label: string; href: string; active: boolean }[] | null;
  /** The List and Board addresses for this same filter. */
  layouts: { list: string; board: string };
  /** The scope the counts cover, in words ("in payments-api", "across all your projects"). */
  scope?: string;
  /** Tasks waiting on a person in this view's scope. */
  needsYou: number;
  /** All and Needs you list their rows in these groups, in this order (empty ones left out); null: one plain list. */
  groups: { key: BrowserTaskGroup; label: string; count: number }[] | null;
  rows: BrowserTaskRow[];
  /** The Board view's columns (Needs you, Queued, Running, Finished); null in the List view. */
  board?: { key: 'needs' | 'queued' | 'running' | 'finished'; label: string; count: number; href: string; empty: string; rows: BrowserTaskRow[] }[] | null;
  /** Archived tasks, offered at the foot of Finished (and current in Archived). */
  archived?: (BrowserLink & { count: number; active: boolean }) | null;
  empty: { text: string; action: BrowserLink | null } | null;
  pages: { first: string | null; next: string | null };
  tools: BrowserLink[];
  newTask: BrowserLink;
  /** Put away old tasks (an approver's): the preview page. */
  putAway?: BrowserLink | null;
  /** Approvers may multi-select non-running tasks to move to the Roadmap. */
  canMoveToRoadmap?: boolean;
  /** v105: subscription windows and monthly budgets, one tile each (an instance operator's; null when there are none). */
  limits: BrowserLimits | null;
  /** The stored-state filter (Any state, Queued, Running, Done, Failed, Cancelled), each a real link starting on page one. */
  states?: (BrowserLink & { active: boolean })[];
};
export type BrowserTaskRow = {
  fileOverlap?: string;
  /** A live build whose latest checkpoint explicitly reports a blocked step. */
  blocked?: true;
  /** Verified totals from this result's saved diff, when it contains line changes. */
  diff?: { additions: number; deletions: number };
  id: string; title: string; href: string; project: string | null; age: string;
  status: { label: string; tone: StatusTone; token: string };
  /** The row's chip word and tone (DESIGN.md): the ask under Needs you, else the headline. */
  word: { word: string; tone: '' | 'needs' | 'ask' | 'live' | 'done' | 'failed' };
  /** What a Needs you row asks: its group. */
  ask: Ask | null;
  /** The row's chip under its group: the specific ask (Plan, Result, Mismatch, Plan changed, Failed, Builder offline), or none. */
  chip: AskChip | null;
  group: BrowserTaskGroup;
  /** The status rank: 0 waits on a person, 1 runs, 2 queued or waiting, 3 finished, 4 stopped or put away. */
  rank: number;
  /** Complete work whose check since acceptance failed, is out of date or can't be read (work-index.ts AfterCheck). */
  check?: 'failed' | 'stale' | 'unreadable';
  /** A passed check is supporting information, separate from what the person needs to review. */
  reviewCheck?: string;
  action: BrowserLink | null; detail: string | null; problem: string | null; notes: string[];
  /** Put away, or Restore in Archived (task-tidy.md): a POST to the task's own route; null for a viewer or live work. */
  tidy?: { action: string; label: 'Archive' | 'Restore'; returnTo: string } | null;
  /** True when an approver can select this row to move to the Roadmap (not archived, moved, or running). */
  movable?: boolean;
  /** Present when this task was moved to the Roadmap. */
  movedToRoadmap?: { itemId: string; by: string; reason: string; at: string };
  /** Work (S2a): what this waiting row asks, as Home said it (its ask, line, one act, an agent's question), on the very
   * row the list sends: Needs you is the page's own rows, never a second copy. */
  need?: BrowserHomeRow;
  /** The tasks this one waits for, by name (for-you.ts): the pieces of one sentence, some of them links. */
  waitsFor?: import('./for-you.js').LinkedWords;
};
/** One limit: a plan's usage window ("Claude · 5-hour, 48%") or a monthly budget ("shop · Budget, $4.20 of $10"). */
type BrowserTaskGroup = WorkIndexGroup;
export type BrowserLimitTile = {
  key: string; name: string; window: string; value: string; unit: string; percent: number;
  detail: string; tone: 'neutral' | 'warning' | 'danger'; marks: number[]; title: string | null; href: string | null;
};
export type BrowserLimits = { tiles: BrowserLimitTile[] };
/** The sidebar's usage chip (limits-ui.ts usageChipOf): the most-used subscription window, stale when its reading is old. */
export type BrowserUsageChip = { text: string; tone: BrowserLimitTile['tone']; stale: boolean; href: string; title: string };
export type BrowserUpdates = {
  current: string;
  /** The latest release the last check found; null before any check has worked. */
  latest: { version: string; newer: boolean; security: boolean; notes: string; url: string } | null;
  updateCommand: string;
  /** The daily check: off by TOOLROLL_NO_UPDATE_CHECK (byEnv) or by this switch; only an operator may flip it. */
  check: { on: boolean; byEnv: boolean; canManage: boolean };
  workers: { name: string; version: string | null; older: boolean }[];
};
export type BrowserCompletionReceipt = {
  runId: number;
  attributes: Record<string, string>;
  heading: string;
  headline: boolean;
  statusToken: string;
  statusTone: string;
  statusLabel: string;
  statusDetail: string;
  report: { state: 'ok'; title: string; summary: string } | { state: 'problem'; problem: string } | null;
  screenshots: { artifactId: number; caption: string }[];
  totalScreenshots: number;
  unavailableScreenshots: number;
  summary: string;
  fullSummary: string | null;
  primaryHref: string;
  primaryLabel: string;
  publicationFailedNote: boolean;
  caveats: string[];
  coverage: { lines: string[]; secondary: boolean } | null;
  publicationState: string;
  publicationWords: string;
  inReview: boolean;
  criteriaWords: string;
  criteriaSub: 'agent-words' | 'agent-unverified' | 'approved-plan';
  diffWords: string;
  diffSub: string;
  secondaryLink: { href: string; label: string };
  reviewHref: string;
};
export type BrowserTaskStatusFallback = {
  checkProgress: import('./store.js').CheckProgress | null;
  receipt: BrowserCompletionReceipt | null;
  statusCard: {
    token: string;
    label: string;
    detail: string;
    action: { label: string; href: string } | null;
    diagnostics: { token: string; label: string; detail: string }[];
  } | null;
};
export type BrowserTaskApproval =
  | { key: string; kind: 'plan-unavailable'; leads: boolean; problem: string; retry: { action: string; source: string } | null }
  | { key: string; kind: 'revision-problem'; leads: boolean; problem: string }
  | { key: string; kind: 'unresolved-profile'; leads: boolean; note: string; editHref: string }
  | { key: string; kind: 'consent-closed'; leads: boolean; title: string; why: string; href: string; actionLabel: string }
  | { key: string; kind: 'sheet'; leads: boolean; sheet: BrowserPlanSheet; decision?: import("./approval-summary.js").ApprovalDecision };
export type BrowserTaskControl = {
  taskId: string;
  surface: 'task' | 'chat';
  inert: boolean;
  stopElsewhere: boolean;
  folded: boolean;
  control: import('./task-control.js').TaskControlView;
  livePause: import('./task-projection.js').LivePauseFact | null;
};
export type BrowserDecisionCard = {
  id: number;
  /** Who asked, as a person reads it; null when the build isn't in this read. */
  agent: string | null;
  askedAt: string;
  taskId: string;
  question: string;
  recap: string;
  project: string | null;
  overdue: boolean;
  degraded: boolean;
  returnTo: string | null;
  options: {
    id: string;
    label: string;
    consequence: string;
    reversible: boolean;
    recommended: boolean;
  }[];
};
export type BrowserPlanRevisionLedger = {
  taskId: string;
  canAct: boolean;
  currentRevision: number;
  currentReason: string;
  currentEvidenceLink: string | null;
  pending: {
    id: number | null;
    revision: number;
    reason: string;
    authorityKind: string;
    changedAuthorityWords: string;
    evidenceLink: string | null;
    document: string;
    parsed: { approach: string; milestones: string[]; dependencies: string[]; risks: string[]; proof: string[] } | null;
    requiresPassword: boolean;
  } | null;
  history: { revision: number; status: string; author: string; createdAt: string; reason: string }[];
};
export type BrowserTaskPullRequest = {
  taskId: string;
  offer: { digest: string; runId: number } | null;
  view: {
    runId: number;
    state: string;
    tone: string;
    label: string;
    prNumber: number | null;
    prHref: string | null;
    detail: string;
    revisionHref: string | null;
    mergeCommitShort: string | null;
    targetBranch: string;
    canMerge: boolean;
    mergeMethod: string | null;
    needsAnyway: boolean;
  } | null;
};
export type BrowserTaskLanding = {
  taskId: string;
  landed: string | null;
  canLand: boolean;
  canUndo: boolean;
  onBranch: boolean;
  kept: { commitShort: string; branch: string; command: string | null; words: string } | null;
  /** The branch moved on, so landing would be refused: what the checklist says about it, and the send back that rebuilds
   * this work on the branch as it is now (null when that can't help, or this viewer can't). */
  behind?: { say: string; act: Extract<MergeReadyAct, { kind: "fix" }> | null } | null;
};
export type BrowserTaskAgentsCard = {
  taskId: string;
  view: import('./task-projection.js').RouteView;
  summary: string;
  canEdit: boolean;
  phases: {
    phase: 'plan' | 'build' | 'repair';
    roleNoun: string;
    options: { value: string; label: string; current: boolean }[];
    staleLabel: string | null;
  }[];
  sizeOptions: { value: string; label: string; selected: boolean }[];
  risky: boolean;
  overrides: { phase: string; roleNoun: string; provider: string; model: string; by: string; at: string }[];
};
export type BrowserScopeFormData = {
  action: string;
  open: boolean;
  summary: string;
  problem: string | null;
  goal: string;
  not: string;
  touches: string;
  acceptance: string;
  budgetUsd: string;
  permissionMode: 'auto' | 'bypassPermissions';
  qualityMode: 'default' | 'strict';
  sawDigest: string;
  autofocusGoal: boolean;
};
export type BrowserTaskLeadBlock =
  | { key: 'history'; instance?: string; history: BrowserFamilyHistory }
  | { key: 'control'; instance?: string; control: BrowserTaskControl }
  | { key: 'problem'; instance?: string; text: string }
  | { key: 'questions'; instance?: string; cards: BrowserDecisionCard[] }
  | { key: 'plan-revisions'; instance?: string; ledger: BrowserPlanRevisionLedger }
  | { key: 'route-change'; instance?: string; text: string }
  /** Questions the Lead answered from what the person had settled, each with its card's id. */
  | { key: 'lead-answers'; instance?: string; csrf: string; cards: { card: number; sent: NonNullable<BrowserActionCard['sent']> }[] }
  | { key: 'fast-grown'; instance?: string; text: string; action: string }
  | { key: 'pull-request'; instance?: string; pr: BrowserTaskPullRequest }
  | { key: 'landed' | 'landing'; instance?: string; landing: BrowserTaskLanding }
  | { key: 'needs-scope'; instance?: string; coordinatorLabel: string | null }
  | { key: 'mirror'; instance?: string; linkHref: string | null; label: string; stateText: string; reopenAction: string | null }
  | { key: 'attempt'; instance?: string; runId: number; runner: string; startedAt: string; minutes: number; degradedText: string | null; peekable: boolean };
export type BrowserTaskSectionContent =
  | { kind: 'result'; receipt: BrowserCompletionReceipt }
  | { kind: 'proposals'; taskHref: string; proposals: BrowserCoordinatorProposal[] }
  | { kind: 'decisions'; items: { id: number; question: string; meta: string }[] }
  | {
      kind: 'incidents';
      planStopped: { line: string; problems: string[] | null; agentSaid: string[] | null } | null;
      items: { id: number; words: string; planAgain: { action: string; fields: Record<string, string> } | null; resolveAction: string | null; resolvedBy: string | null }[];
    }
  | { kind: 'attempts'; heading: boolean; rows: { id: number; noun: string; badgeWord: string; badgeClass: string; reason: string | null; bits: string[]; startedAt: string }[] }
  | { kind: 'spend'; rows: { provider: string; summary: string }[] }
  | { kind: 'steering'; notes: { author: string; createdAt: string; standingWords: string; readAt: string | null; note: string }[]; form: { action: string; run: number | null; key: string | null; destinationWords: string } | null }
  | { kind: 'findings'; taskHref: string; canAct: boolean; items: { id: number; state: string; line: string; standing: string; from: string; round: number; runId: number | null; head: string | null; scopeDigest: string | null; canClose: boolean; canResend: boolean; closeLabel?: string }[] }
  | { kind: 'repairs'; taskHref: string; canAct: boolean; items: { state: string; words: string; repairTask: string | null; sourceRun: number }[] }
  | {
      kind: 'evidence';
      taskHref: string;
      canAct: boolean;
      pairs: { reading: string; words: string; beforeRun: number; afterRun: number | null; screenshots: number; beforeScreenshots?: number[]; afterScreenshots?: number[] }[];
      stepWords: string | null;
      stepOutput: string | null;
      failingFirst: boolean;
      latestFailedRun: number | null;
      hasRun: boolean;
      captures: { id: number; provider: string; run: number; label: string | null; text: string }[];
    }
  | { kind: 'handover-note'; text: string }
  | {
      kind: 'scope';
      noPlanNote: boolean;
      release: {
        kind: 'carried' | 'anchor';
        version: string;
        approver: string | null;
        anchorTask: string | null;
        pr: number | null;
        carrying: boolean;
        state: string;
        why: string | null;
        untilLabel: string;
        landed: { task: string; shaShort: string; filesSummary: string }[];
        obligations: string[];
        nightly: { outcome: string | null; shaShort: string; openMainFailures: number } | null;
        githubNightly: string[];
        stopAction: string | null;
      } | null;
      reuseRecipeHref: string | null;
      auditHref: string;
      agents: BrowserTaskAgentsCard | null;
      revision: {
        problem: string | null;
        kindLabel: string;
        sourceRun: number;
        comments: { author: string; image: { run: number; artifact: number } | null; path: string | null; line: number | null; note: string }[];
        lineage: string[];
      } | null;
      repairChain: import('./store.js').RepairChainRow | null;
      form: BrowserScopeFormData | null;
    }
  | {
      kind: 'report';
      placeholder: boolean;
      problem: { text: string; runId: number } | null;
      ok: {
        runId: number;
        title: string;
        summary: string;
        report: string;
        items: import('./scout-report.js').ReportItem[];
        shots: { file: string; artifactId: number | null; caption: string; problem: string | null }[];
        followUps: { title: string; goal: string; index: number; canFile: boolean; noRepo: boolean }[];
        followUpAction: string;
      } | null;
    }
  | { kind: 'waits-for'; taskId: string; canAct: boolean; waitsFor: { id: string; state: string | null; admitted: boolean }[]; candidates: { id: string; title: string }[] }
  | { kind: 'holds'; items: { text: string; until: string | null }[] }
  | {
      kind: 'task-diagnostics';
      identity: { taskId: string; executionTitle: string | null; repoName: string | null; provenance: string | null; isReport: boolean };
      dispatch:
        | null
        | {
            kind: 'assigned-assessment';
            runId: number;
            accepted: { approver: string; note: string | null } | null;
            reasons: string[];
            matrix: BrowserResultChecksView['matrix'];
            semanticCoverage: BrowserResultChecksView['semanticCoverage'];
          }
        | {
            kind: 'box';
            tone: 'ok' | 'problem';
            isFailedClass: boolean;
            title: string;
            code: string;
            workToken: string;
            prefixRunLink: number | null;
            detailText: string;
            strongBlockerTitle: string | null;
            automaticRecoveryBadge: boolean;
            detailSuffix: string;
            runningLink: { runner: string; runId: number } | null;
            actionLink: { prefix: string; label: string; href: string; suffix: string } | null;
            repairDependency: { endpoint: string; blockerId: string; canRetry: boolean; replacements: { id: string; title: string }[] } | null;
            recoveryStartWorker: { label: string; firstConnection: boolean; command: string; href: string } | null;
            recoveryLink: { label: string; href: string } | null;
            reviewRetry: { state: string; attempts: { attempt: number; outcome: string | null; runId: number; reason: string | null }[] } | null;
            reviewLink: { label: string; href: string } | null;
            acceptProof: { action: string; run: number; humanReview: boolean } | null;
            proofDetails: {
              summary: string;
              matrix: BrowserResultChecksView['matrix'];
              runId: number;
              semanticCoverage: BrowserResultChecksView['semanticCoverage'];
              reviewConflict: boolean;
              repairChain: import('./store.js').RepairChainRow | null;
            } | null;
          };
      actsBar: {
        taskId: string;
        primary: { verb: string; label: string; hidden: Record<string, string>; why: string; whyClass: string } | null;
        approvalTakesPrimary: boolean;
        backToFilingOrder: boolean;
        showHold: boolean;
        unholdLabel: string | null;
        claimedNote: { stalled: boolean } | null;
      };
    }
  | { kind: 'record'; pack: import('./evidence-pack.js').EvidencePack };
/** A structured section or manage panel on the task page. */
export type BrowserTaskSection = { id: string; title: string; content: BrowserTaskSectionContent; open: boolean; count: number | null };
/** `at`: a moment, shown in the reader's own time ("16:39", "Yesterday 16:39", "Sep 28").
 * `vital`: the short label to use when this fact also matters above the plan or result. */
export type BrowserTaskFact = { label: string; vital?: string; parts: (string | BrowserLink | { seal: string } | { at: string })[] };
/** One entry in a task's thread, in time order beside the task's own
 * conversation: the plan, the agent's progress notes and results, its
 * questions, and the person's replies. */
export type BrowserTaskThreadItem = {
  proof?: { task: string; run: number };
  key: string; at: string; kind: 'filed' | 'plan' | 'progress' | 'result' | 'question' | 'reply';
  who: 'agent' | 'person'; author: string; title: string; text: string | null;
  link: BrowserLink | null; progress?: import('./task-projection.js').MilestoneProgressView[] | null;
  more: { summary: string; receipt: BrowserCompletionReceipt } | null;
};
export type BrowserPlanTermRow = {
  label: string;
  words: string;
  lines: string[];
  touchPaths?: string[];
  criteria?: { statement: string; evidence: string }[];
  note?: string;
};

export type BrowserPlanSheet = {
  digest: string;
  decision?: import("./approval-summary.js").ApprovalDecision;
  deliverable: "report" | "branch";
  lead: string;
  approachRest: string;
  coordinator: { label: string; filedAgo: string | null } | null;
  reportNote: boolean;
  originNote: string | null;
  revisionLead: string | null;
  revising: boolean;
  unparsedDocument: string | null;
  goalShown: string | null;
  briefShown: string | null;
  revisionCard: {
    sourceRun: number;
    sourceHref: string;
    comments: {
      author: string;
      note: string;
      path: string | null;
      line: number | null;
      image: { run: number; artifact: number } | null;
    }[];
  } | null;
  release: {
    texts: string[];
    ciRunningNote: string | null;
    asksAgain: string[];
    extraLines: string[];
  } | null;
  steps: string[];
  doneWhen: {
    criteria: { statement: string; evidence: string }[];
    extraProof: string[];
  };
  before: {
    amendment: {
      heading: string;
      lines: { prefix: string; mono: string | null }[];
      why: string | null;
    } | null;
    summaryWarnings: string[];
    revisionNotes: string[];
    revisionChanges: BrowserPlanTermRow[];
    warnings: string[];
    riskyRows: BrowserPlanTermRow[];
    risks: string[];
    dependencies: string[];
    contractNote: { text: string; run: number | null } | null;
    committee?: {
      members: string[];
      agreementSummary: string;
      disagreements: { topic: string; drafterA: string; drafterB: string; resolution: string }[];
      drafts: { label: string; agent: string; approach: string }[];
    } | null;
  };
  mayDo: {
    decisions: BrowserPlanTermRow[];
    whyModel: string | null;
    /** Plain-English quota-aware model routing reason (shown inside folded Details on PlanSheet). */
    routingReason?: string | null;
    usualSummary: string;
    usual: { label: string; words: string }[];
    versionShort: string;
    /** The filed terms kept exactly (or, revised, the previous version's): said, with the planner's record. */
    record: { run: number; words: string } | null;
  };
};

export type BrowserPlanEditor = {
  action: string;
  open: boolean;
  problem: string | null;
  sawDigest: string;
  goalBrief: string | null;
  permissionMode: string | null;
  qualityMode: string;
  budgetMicrousd: string;
  goal: string;
  touches: string;
  not: string;
  requirements: { value: string; how: string; plannedEvidence: string[] | null }[];
  added: string;
  addedHow: string;
  stepsHref: string | null;
};

export type BrowserPlanDocEditor = {
  action: string;
  sawPlan: string;
  document: string;
};

/** The task's metadata, grouped for the Details panel (desk) or sheet (phone). */
export type BrowserTaskDetailGroup = { title: 'Work' | 'Links' | 'Review' | 'About'; facts: BrowserTaskFact[] };
export type BrowserTaskView = {
  kind: 'task';
  /** The family as read for a batch preview. */
  archiveVersion?: string;
  id: string; title: string; project: string | null; scout: boolean;
  tabs: (BrowserLink & { active: boolean })[];
  version: { label: string; current: BrowserLink } | null;
  /** Put away (task-tidy.md): "Archived by tidy: <why>", when, and Restore for an approver. */
  archived?: { words: string; at: string; restore: { action: string; returnTo: string } | null } | null;
  /** Moved to Roadmap (v220): link to the Roadmap item, who/when/reason, and Restore for an approver. */
  movedToRoadmap?: { itemId: string; itemTitle: string | null; itemHref: string; label: string; words: string; at: string; restore: { action: string; returnTo: string } | null } | null;
  /** Non-running task an approver can move to the Roadmap (opens the Move to Roadmap dialog). */
  moveToRoadmap?: { taskId: string; title: string; repo: string | null } | null;
  /** Task created by promoting a Roadmap item that had earlier moved-from task(s). */
  promotedFromRoadmap?: { itemId: string; itemTitle: string | null; itemHref: string; earlierTasks: { taskId: string; title: string; href: string }[] } | null;
  /** The status card; `statusCard` stands in when no assignment projection exists. */
  status: AssignmentCard | null;
  statusCard?: BrowserTaskStatusFallback | null;
  /** While it waits for other tasks: which ones, by name, in place of the status sentence. */
  waitsFor?: import('./for-you.js').LinkedWords;
  /** The approval ceremony or its updated terms when `approve` isn't shown. */
  approval: BrowserTaskApproval | null;
  /** Check again (a build Toolroll could not prove stopped from this computer), when the status asks for it. */
  recheckStopped?: { action: string; run: number } | null;
  /** Build again, in place, when the status asks for it (a result built to an earlier plan). */
  /** `pins`: the build and approved plan the page read, which a local owner's Retry binds to (local-owner slice 3). */
  rebuild?: { action: string; pins?: { run: number; digest: string } | null } | null;
  /** What a failed task missed, in one line (the requirement it missed, the failing check's error line, or the stop
   * reason), the evidence line behind it, one suggestion of what to change, and where to see it (its build's result
   * page, or that exact check-log line); and Retry itself, its note starting with the suggestion. */
  failure?: BrowserFailure | null;
  /** A planner's own backoff: the last planning attempt's failure in one line, and what its agent said (cleaned by the
   * engine, at most eight lines; null when nothing was kept). Null unless it waits to plan again. */
  planning?: { line: string; agentSaid: string[] | null } | null;
  retry?: { action: string; note?: string; pins?: { run: number; digest: string } | null } | null;
  /** Run checks in place, on a status row that offers it: posts and comes back to this page. */
  runChecks?: BrowserRunChecks | null;
  /** A live build: the step it is on (or stuck on, with the act that helps), and the earlier attempts that stopped
   * before it, folded into one quiet line. */
  progress?: { line: string; stuck: { step: number; why: string | null; line: string; action: BrowserLink | null } | null;
    /** The plan's steps and where each stands, from the latest checkpoint (all pending before the first). */
    steps?: { title: string; state: "pending" | "current" | "completed" | "blocked" }[] } | null;
  /** The Plan row: the plan's lead sentence, who wrote it and when, and its body (the plan sheet and the plan's editor;
   * only the editor while the approval shows the sheet). `planning`: a planner is writing it now. Null: no plan yet.
   * `key` names what the body holds (the editor alone, or the sheet of one exact plan): the page installs the body once
   * and again when the key changes. */
  plan?: {
    lead: string | null;
    by: string | null;
    at: string | null;
    planning: boolean;
    updating?: boolean;
    key: string;
    card?:
      | null
      | { kind: 'updating' }
      | { kind: 'requested'; planAuto: boolean; running: boolean }
      | {
          kind: 'execution';
          approved: boolean;
          milestoneCount: number | null;
          standing: string;
          document: string;
          parsed: { approach: string; milestones: string[]; dependencies: string[]; risks: string[]; proof: string[] } | null;
          contract: import('./task-projection.js').PlanContractView | null;
        };
    sheet?: BrowserPlanSheet | null;
    docEditor?: BrowserPlanDocEditor | null;
  } | null;
  /** What the agent did last on the live run, and when; the page words it against its own clock (activity-line.ts). */
  activity?: RunActivity | null;
  /** The task's live room (GET /live?room=task:<root>): change nudges and who else has it open. */
  live?: { room: string; at: string | null } | null;
  /** The work panel's run (docs/plans/task-page-steps.md "Watch the work"): the live build, else the latest one, who ran it,
   * and its records window on the run page (null on a page that asks for a password). Null: no build yet. */
  work?: { run: number; live: boolean; agent: string; transcript: string | null } | null;
  /** Stop, on the Building card: the exact live build's stop form (posts its run id). */
  stop?: { action: string; run: number } | null;
  /** The running attempt's composer (steer-controls.ts): what it takes, said plainly, and its note box when it takes
   * notes. Pause and Stop stay as `pause` and `stop`. */
  steering?: { controls: BrowserAgentControls; steer: { action: string; run: number } | null } | null;
  /** This task's latest attempts, newest first: a draft this tab wrote for one that has since ended shows with a way
   * to send it to the next attempt. */
  steerRecent?: number[];
  /** Pause and Pause and steer, beside Stop: the same exact live Claude build, one request id per form (Pause, the note,
   * Resume), where its latest pause stands (null: running), and until when a paused build can wait before it ends. */
  pause?: { action: string; run: number; state: "pausing" | "paused" | null; requests: [string, string, string]; until?: string | null; limitMs?: number | null } | null;
  /** The Building card's link to the live build's own record ("Build #N record", /r/<id>). */
  record?: BrowserLink | null;
  earlier?: { summary: string; attempts: { label: string; href: string; text: string | null }[] } | null;
  /** Server cards that may need a person now (stop/resume, scope prompt, plan, live attempt). */
  lead: BrowserTaskLeadBlock[];
  facts: BrowserTaskFact[];
  sections: BrowserTaskSection[];
  manage: BrowserTaskSection[];
  /** The armed cancel form; null once the task cannot be cancelled. */
  cancel: { open: boolean; action: string; fields: Record<string, string>; hasCoordinator: boolean; draft: string | null } | null;
  /** "Do this every time…": Settings → Flows with the matching starter flow marked. */
  everyTime?: { href: string; starter: string } | null;
  /** The task's road, Plan → Approval → Build → Checks → Ready (four for a report), from recorded facts. */
  journey?: JourneyStep[] | null;
  /** The page's step rows (workspace-ui.ts stepRowsOf over this view, after every change the server made to it): the
   * steps are the page. Null: no road (cancelled, or no status), so the page keeps its status block. */
  steps?: StepRow[] | null;
  /** The thread's server-side entries; the conversation's messages join them in time order. */
  thread?: BrowserTaskThreadItem[];
  details?: BrowserTaskDetailGroup[];
  /** Where to message the agent when this page carries no conversation (null: messaging isn't available here). */
  chatHref?: string | null;
  /** One page per task (docs/plans/one-page-task-and-agent.md): the tab the address names (Activity when none). */
  tab?: BrowserTaskTab;
  /** The Result tab: the selected attempt's result exactly as its result page shows it, whether it is the task's
   * current one (the header then owns its status and ceremonies), and every result attempt to pick from. Null: none yet. */
  result?: { selected: NonNullable<BrowserResultView["selected"]>; current: boolean; attempts: { label: string; href: string; current: boolean }[];
    /** What the result shows, as one stamp (every check, note and control in it; never a form's fresh request token): the
     * page holds the result it loaded and says when a newer one is ready, so its evidence and decision always agree. */
    revision: string } | null;
  /** An earlier result, not the task's current work (one-workspace plan S1): the page shows that result and a way to the
   * current work, and nothing that acts on the current work (no Stop, note, approval, retry or completion of it). */
  historical?: { label: string; href: string } | null;
  /** Where the approval sits: under the header when it is the thing to do now, else at the top of the Plan tab. */
  approvalPlacement?: "lead" | "plan";
  /** The kit approval box (DESIGN.md): the act's form and the facts that decide password, one click or none;
   * `sheet` is the structured plan sheet it signs. Null when nothing waits on this person's approval here. */
  approve?: { action: string; fields: Record<string, string>; label: string; heading: string; text: string;
    kind: import("./design/kit.js").ApprovalKind; facts: { passwordless: boolean; remembered: boolean; automatic?: boolean };
    /** When a remembered password stops counting (ISO); the page words it in the viewer's zone. */
    rememberedUntil: string | null;
    /** The plan sheet alone (no editor, no form): what Home and TaskView render natively. */
    sheet: BrowserPlanSheet | null;
    /** The in-place plan editor and its own form (outside the approval's form): what Request changes opens. */
    editor: BrowserPlanEditor | null;
    /** The terms line in words, when the rule isn't one of the kit's (easy-start C5: a laptop's own owner). */
    termsWords?: string } | null;
  /** The web decision card: shown by default on a task page (`?decide=0` or `?edit=plan` opts out) when the viewer is an
   * approver and a sheet approval with decision data is waiting. Uses the same approval digest, nonce, cancel pins and plan door. */
  decide?: {
    decision: import("./approval-summary.js").ApprovalDecision;
    approve: NonNullable<BrowserTaskView["approve"]>;
    cancel: { action: string; fields: Record<string, string> } | null;
    planAction: string;
    /** The next plan waiting on this person (its card's address) and how many others wait; null when none does. */
    next: { href: string; left: number } | null;
  } | null;
  /** Ship: the pull request's checks, each on one time axis (task ship's twin). Null: no checks read yet. */
  ship?: { pr: number; head: string; state: "running" | "passed" | "failed" | "none"; rows: import("./design/kit.js").TimingRow[]; summary: string; observedAt: string } | null;
  /** "Can I merge?" (merge-checklist.ts; `toolroll task ready` is its twin): each row and its blocker's form. Null: no result yet. */
  mergeReady?: MergeReadyView | null;
  /** A release's own steps (release status's twin). Null: this task is no release, or nothing recorded. */
  release?: { tag: string; version: string; pr: number | null; state: "running" | "waiting" | "failed" | "done"; rows: import("./design/kit.js").TimingRow[];
    headline: string; stopped: { step: string; message: string; at: string } | null; startedAt: string;
    /** The step it is on now, and where that is in its steps. */
    at?: { step: string; name: string; index: number; of: number } | null } | null;
  /** How the plan was approved: by whom and how, or the rule that approved it automatically. */
  approved?: { by: string; at: string; automatic: boolean; rule: string | null; how: string; version: string; viaLead?: boolean } | null;
  /** ⋯ More actions: the task's secondary acts, the same order on the task and agent pages, destructive last. */
  more?: BrowserTaskMore[];
  /** The task's full audit record (its link in the header); it moved out of More (docs/plans/plain-toolroll.md P1.3). */
  audit?: { label: string; href: string } | null;
};
export type BrowserTaskTab = "activity" | "result" | "plan" | "attempts";
/** One ⋯ item: a plain link, a copy of this page's address, a one-click POST (never a ceremony), or a go-to that switches
 * to the tab holding the item's own form, opens it and focuses it (`target`: that element's id). */
export type BrowserTaskMore = { group: "work" | "share" | "danger"; label: string } & (
  | { kind: "link"; href: string }
  | { kind: "copy" }
  | { kind: "post"; action: string; fields: Record<string, string> }
  | { kind: "move-to-roadmap" }
  | { kind: "goto"; tab: BrowserTaskTab; target: string });
/** One project on the Projects page; opening it is a POST to /projects/open. */
export type BrowserProjectRow = {
  name: string; path: string; shortPath: string;
  /** The project's own page (/projects/<name>). */
  href: string;
  /** The session's open project. */
  open: boolean;
  /** When it was last opened here; null for a project only seen in the queue. */
  openedAt: string | null;
  /** The row's chip: something waits on this person, or runs; null for neither. */
  status: 'needs' | 'running' | null;
  /** How many of its tasks wait on this person (the chip's "2 waiting on you"); 0 when none or not scanned. */
  waiting: number;
  /** Its counts in words ("2 need you · 1 running"); null when not scanned. */
  summary: string | null;
};
export type BrowserProjectCloneReview = {
  createPrivate?: boolean;
  nonce: string;
  nameWithOwner: string;
  shortTarget: string;
  diskUsageKib: number | null;
  sizeLabel: string;
  large: boolean;
  localOwner: boolean;
  terms: string;
  problem: string | null;
};
export type BrowserBlockedProject = {
  path: string;
  name: string;
  shortPath: string;
  message: string;
  checking: boolean;
  canAct: boolean;
};
export type BrowserCheckingProject = {
  path: string;
  name: string;
  shortPath: string;
  /** True after a completed probe found the folder unreachable (rendered as "Unavailable" instead of "checking…"). */
  unavailable?: boolean;
};

export type BrowserProjectsView = {
  kind: 'projects';
  /** Arrived from New task: choosing where the task belongs. */
  choosing: boolean;
  /** A refusal that belongs to the page, not to one form (already says what didn't change). */
  problem: string | null;
  /** A neutral line (a finished clone). */
  said: string | null;
  returnTo: string;
  recent: BrowserProjectRow[];
  available: BrowserProjectRow[];
  /** Saved projects blocked from reading (e.g. macOS TCC refusal), shown once as needs-you with Try again / Remove. */
  blocked?: BrowserBlockedProject[];
  /** Saved projects whose startup/reconnect probe has not confirmed them yet (shown as "checking…", never admitted). */
  checking?: BrowserCheckingProject[];
  /** The add ways, the clone review a preview minted, and whether the drawer opens at once
   * (a refused GitHub link, shown next to its field). */
  add: {
    github:
      | null
      | { enabled: false; why: string }
      | { enabled: true; canCreate?: boolean; roots: { value: string; label: string }[]; linkProblem: string | null };
    local: {
      outside: boolean;
      pick: boolean;
      browsable: boolean;
      pathProblem: string | null;
      pathValue: string;
    };
    review: BrowserProjectCloneReview | null;
    openOnLoad: boolean;
  };
};
export type BrowserResultTab = 'summary' | 'changes' | 'checks';
export type BrowserFamilyHistory = {
  rootId: string;
  problem: string | null;
  otherActive: number;
  versions: {
    id: string;
    label: string;
    current: boolean;
    statusLabel: string;
    href: string;
    runs: { id: number; href: string; outcomeLabel: string | null }[];
  }[];
};
export type BrowserResultNextControl =
  | { kind: 'link'; label: string; href: string }
  | { kind: 'post'; action: string; label: string; fields: Record<string, string>; returnTo?: string };
export type BrowserResultIntent = {
  approval: string;
  approvedAt: string | null;
  goal: string;
  outOfScope: string | null;
  touches: string[];
  plan: { revision: number; shaShort: string; approach: string | null } | null;
};
export type BrowserCompletionForm = {
  action: string;
  receipt: string;
  run: number;
  pullRequestTo: string | null;
  accept: { note: string | null } | null;
};
export type BrowserResultShot = {
  artifactId: number;
  caption: string;
  sha256?: string;
  commentable: boolean;
};
export type BrowserResultSummaryView = {
  lead: 'report' | 'screenshots' | 'changes' | 'summary';
  report: null
    | { state: 'missing' }
    | { state: 'problem'; problem: string }
    | {
        state: 'ok';
        title: string;
        artifactId: number;
        truncated: boolean;
        document: string;
        followUps: number;
        taskHref: string;
        items: import('./scout-report.js').ReportItem[];
        shots: { file: string; artifactId: number | null; caption: string; problem: string | null }[];
      };
  screenshots: BrowserResultShot[];
  unavailableShots: { path: string; problem: string }[];
  filesLead: { paths: string[]; more: number; changesHref: string } | null;
  noChangeNote: string | null;
  agentAccount: { conclusion: string | null; changes: string[]; verification: string[]; reportNotes: string[] } | null;
  followUps: { severity: 'Medium' | 'Low'; file: string; line: number; scenario: string; sendAction: string | null; pointer: string }[];
  details: {
    runId: number;
    runner: string;
    provider: string;
    agent: string | null;
    finishedAt: string | null;
    base: string | null;
    head: string | null;
    headSource: string | null;
    evidenceSources: string[];
    publication: {
      state: string;
      words: string;
      prNumber: number | null;
      prUrl: string | null;
      ciState: string;
      lastCheckAt: string | null;
      ciFailing: boolean;
    };
    links: { label: string; href: string }[];
  };
};
export type BrowserResultChangesView = {
  noTerminal: boolean;
  scout: boolean;
  stat:
    | null
    | { problem: string }
    | { baseShort: string; headShort: string; fileCount: number; additions: number; deletions: number; binaryCount: number; filesTruncated: boolean };
  outsideTouches: string[];
  files: {
    path: string;
    additions: number | null;
    deletions: number | null;
    renamedFrom: string | null;
    anchor: string | null;
    editorHref: string | null;
    outsideTouches: boolean;
    cited: boolean;
    priorityBand: number;
    priorityReasons: string[];
  }[];
  canAnnotate: boolean;
  hasEditorLinks: boolean;
  diff:
    | { kind: 'none' }
    | { kind: 'problem'; problem: string }
    | { kind: 'empty' }
    | { kind: 'raw'; text: string | null; truncated: boolean; downloadHref: string; downloadLabel: string }
    | {
        kind: 'files';
        files: {
          path: string;
          oldPath: string | null;
          anchor: string | null;
          additions: number | null;
          deletions: number | null;
          lazyHref: string | null;
          hunks: import('./result-projection.js').ReviewDiffHunk[];
        }[];
        commentable: boolean;
        patchTruncated: boolean;
        linesTruncated: boolean;
        downloadHref: string;
        downloadLabel: string;
      };
};
export type BrowserResultChecksView = {
  previousAssessment: { severity: string; isProblem: boolean; path: string | null; line: number | null; note: string; author: string; canRequestChange: boolean }[];
  noChangeNoDirect: boolean;
  hasProof: boolean;
  verdictLine: { token: string; words: string; checkNow: string | null } | null;
  acceptedLine: { humanReview: boolean; by: string; at: string; note: string | null } | null;
  signedCriteriaCount: number;
  matrix: {
    id: string;
    statement: string;
    state: string;
    label: string;
    badgeClass: string;
    awaitingAssessment: boolean;
    confirmed: boolean;
    upheldOnly: boolean;
    detail: string[];
    review: { judgement: string; note: string; author: string } | null;
    coverage: { state: string; gaps: string[]; priorSupport?: string; words: string; assets?: string } | null;
    requiredLabels: string;
    answered: { kindLabel: string; refs: { ref: string; anchor: string | null; artifactId: number | null }[] }[];
  }[];
  semanticCoverage: { satisfied: 'satisfied' | 'unsettled' | 'unsatisfied'; policy: string; upheldCount: number; total: number } | null;
  reviewConflict: boolean;
  repairChain: import('./store.js').RepairChainRow | null;
  reviewerFindings: { severity: string; isProblem: boolean; path: string | null; line: number | null; note: string; author: string; canRequestChange: boolean }[];
  proofProblem: string | null;
  checkLog:
    | { state: 'none'; off: boolean }
    | { state: 'damaged'; problem: string }
    | { state: 'ok'; truncated: boolean; bytesStored: number; bytesOriginal: number; lines: string[]; downloadHref: string; downloadLabel: string }
    | null;
  agentChecks: { hideWhenEmpty: boolean; items: { command: string; exitCode: number; summary: string }[] } | null;
  screenshots: { hideWhenEmpty: boolean; required: boolean; leadIsScreenshots: boolean; totalCount: number; shownCount: number; unavailableCount: number; shown: BrowserResultShot[] } | null;
  caveats: { hideWhenEmpty: boolean; items: string[] } | null;
  followUps: {
    checks: { state: string; text: string; batchMode: string | null; commitShort: string; meta: string; logHref: string | null }[];
    quick: boolean;
    full: boolean;
    canAct: boolean;
    action: string;
    returnTo: string;
    testsTask: string | null;
    addTestsAction: string | null;
    setupHref: string | null;
  } | null;
  agentOwnAccount: string[];
  reviewRetry: { state: string; attempts: { attempt: number; outcome: string | null; runId: number; reason: string | null }[] } | null;
};
export type BrowserResultRequestComment = {
  id: number;
  path: string | null;
  line: number | null;
  editorHref: string | null;
  note: string;
  author: string;
  createdAt: string;
  image: { run: number; artifact: number; caption: string | null; dropAction: string | null; dropTab: BrowserResultTab; returnTo: string } | null;
};
export type BrowserResultRequest = {
  runId: number;
  comments: BrowserResultRequestComment[];
  reviseFromComments: { action: string; batch: string; source: string; returnTo: string; buildNow?: boolean } | null;
  pastComments: BrowserResultRequestComment[];
  revisions: { id: string; title: string; approved: boolean; standing: string; tone: string }[];
  availability: 'ok' | 'signed-out' | 'no-diff' | 'unverified-diff';
  chatHref: string;
  form: {
    action: string;
    batch: string;
    source: string;
    recordedKeys: string;
    noteMaxLength: number;
    noted: boolean;
    buildNowOnSendBack: boolean;
    returnTo: string;
    tab: BrowserResultTab;
    requestToken: string;
  } | null;
};
export type BrowserResultLearning = {
  contextProblem: string | null;
  skillsSnapshot: {
    packages: {
      name: string;
      shaShort: string;
      source: string;
      fileCountLabel: string;
      kb: number;
      skillMd: string;
      files: string[];
    }[];
  } | null;
  knowledgeSnapshot: {
    revision: number;
    inheritedFrom: number | null;
    instructions: string | null;
    references: { title: string; path: string | null; sourceRevision: string | null; content: string }[];
    omitted: { title: string; reason: string }[];
  } | null;
  skillTestProblem: string | null;
  skillTest: {
    run: number;
    repo: string;
    sourceRun: number | null;
    feedback: string | null;
    revisions: string[];
    canRevise: boolean;
    nonce: string | null;
  } | null;
  learning: {
    repo: string;
    identity: string;
    revision: number;
    canManage: boolean;
    source: number;
    lessons: {
      id: number;
      version: number;
      sha: string;
      observation: string;
      action: string;
      lastIncluded: string;
      kindLabel: string;
      isProject: boolean;
      status: string;
      source: number;
      reviewer: number;
      metaSummary: string;
      evidence: { runId: number | null; artifactId: number; excerpt: string; sha256: string }[];
    }[];
  } | null;
};
/** The shared result panel in structured parts: tabs, history, feedback and learning carry typed data;
 * React renders them natively without HTML injection. */
export type BrowserResultPanel = {
  attributes: Record<string, string>;
  back?: { href: string; label: string } | null;
  failed?: { reason?: string; line: string; evidence: string | null; link: { label: string; href: string } | null } | null;
  showHeadStatus?: boolean;
  showPanelAction?: boolean;
  headVerdict?: {
    hasCurrentOutcome: boolean;
    statusToken: string;
    status: TaskStatus | null;
  };
  heading: string;
  outcome: string;
  /** The shared task status (task-status.ts): headline, sentence and detail rows. */
  status: TaskStatus | null;
  reviewHistory: string | null;
  attention: string[];
  /** Requirements only a person can confirm, in plain words, and the one
   * Accept that records the decision (null when it is not offered here). */
  youCheck: { lines: string[]; items: BrowserCheckItem[]; accept: { action: string; run: number; returnTo: string } | null } | null;
  /** The Requirements row's counts, so it updates as the person answers their checks (null when it doesn't count them). */
  requirements?: { met: number; total: number; yours: number } | null;
  /** Storage limits on saved output (shortened logs or diffs): shown on request. */
  limits: string[];
  tabs: { key: BrowserResultTab; label: string; count: string; href: string; active: boolean }[];
  summary: BrowserResultSummaryView;
  changes: BrowserResultChangesView;
  checks: BrowserResultChecksView;
  history: BrowserFamilyHistory | null;
  learning: BrowserResultLearning | null;
  request: BrowserResultRequest | null;
  /** A browser session may attach feedback to this result's sealed diff. */
  canRequest: boolean;
  /** Send back, as data (the request form's own fields): the run's comment route, the saved notes it seals (`batch`),
   * the diff it is about (`source`) and this read's request token. Work's panel posts it in place. Null when the form
   * isn't offered. */
  sendBack?: { action: string; batch: string; source: string; request: string; buildNow?: boolean } | null;
  /** Needs you: the one action that resolves it, first and filled; `confirm` posts behind the password. */
  need: BrowserNeedAction | null;
  /** The feedback section holds only the closed form (no notes, revisions or history). */
  requestQuiet: boolean;
};
/** One "You check this one" item and the evidence to judge it by: the
 * changed lines it cites (or, citing none, the change's own first lines),
 * its screenshots, and the agent's note. Wrapped text, never sideways. */
export type BrowserCheckItem = {
  id: string; statement: string; words: string; note: string | null;
  excerpts: { path: string; cited: boolean; lines: { kind: "addition" | "deletion" | "context"; line: number | null; text: string }[]; more: number }[];
  shots: { src: string; href: string; caption: string; image?: import("./result-review.js").FeedbackImage }[];
};
/** The result's one decision: what Accept is called, why it isn't plain
 * Accept and finish, and what pressing it does. `base`: the same words before
 * the person's own checks, which the page adds as they answer them. */
type BrowserResultDecision = { label: AcceptLabel; ready: boolean; why: string | null; effect: string; sentence: string;
  base?: { label: AcceptLabel; ready: boolean; why: string | null } };
/** A Needs you action: a link, (Check again, Build again) one
 * button, or (on the result itself) Accept, which records the person's acceptance; `note` asks why
 * when the evidence disagrees. */
export type BrowserNeedAction = { label: string; href: string | null; confirm: { action: string; run: number; returnTo: string } | null;
  accept?: { action: string; run: number; returnTo: string; note: string | null } | null;
  /** Build again (a result built to an earlier plan): one button, the task page's requeue. */
  rebuild?: { action: string } | null };
export type BrowserResultView = {
  kind: 'result';
  results: { title: string; href: string; at: string; status: { label: string; tone: StatusTone } | null; notes: string[]; current: boolean; needsYou: boolean }[];
  /** How many results need a person; the list's cap when it is full. */
  attention: number;
  capped: number | null;
  missing: string | null;
  beyond: boolean;
  selected: {
    taskId: string; title: string; project: string | null; build: number | null;
    taskHref: string; chatHref: string;
    status: { label: string; tone: StatusTone; token: string };
    problem: string | null;
    next: { kind: string; title: string; detail: string; control: BrowserResultNextControl } | null;
    /** Accept and finish: the exact receipt read; `accept` when the one request also records the person's acceptance
     * (`note`: the words over the reason field it asks for, or null for none). */
    complete: { action: string; receipt: string; run: number; accept?: { note: string | null } | null; returnTo?: string } | null;
    /** How its run went (docs/plans/run-efficiency.md): recorded numbers only, unknowns null. */
    efficiency?: import("./run-efficiency.js").RunEfficiency | null;
    /** What its network was and what its proxy saw (egress.ts): display only. */
    network?: import("./egress.js").RunNetworkRecord | null;
    /** Where the time went: its release check's parts and the task's deploys (latency-timeline.ts), display only. */
    timing?: import("./latency-timeline.js").TimingView | null;
    /** Words for the result's Accept: Accept and finish when offered, else the Needs you acceptance. */
    decision: BrowserResultDecision | null;
    checks: { detail: string; problem: boolean; logHref: string | null } | null;
    /** A refuted result's recorded disagreements: the headline when the report doesn't match the changes (null when a
     * failed check is the blocker, so the status keeps its own), each disagreement in plain words with the changed lines
     * it concerns (`absent`: a file the changes don't have), and the recorded words they already say, so no caveat
     * repeats them. Null otherwise. */
    mismatch: { headline: string | null; rows: { text: string; path: string | null; lines: string | null; href: string | null; absent: boolean; noteLabel: string | null }[]; said: string[] } | null;
    /** The one ink act that resolves the result, the one outline act beside it, and why it can't be accepted yet (result-acts.ts). */
    acts: ResultActs;
    /** The facts the acts were chosen from, so the page chooses again as the person answers their checks. */
    actFacts?: ResultActFacts;
    /** Run checks on this result's commit: the project's check, when it didn't run. */
    runChecks: BrowserRunChecks | null;
    /** Explicit retry for a failed automatic review while attempts remain; null for retired reviews or exhausted retries. */
    retryReview?: { action: string; run: number; label: string; returnTo?: string } | null;
    /** A failed build's result: what it missed and the suggestion Retry's note starts with; Retry itself when the task
     * can be retried from here. Null for every other result. */
    failure?: (BrowserFailure & { retry: { action: string; note: string; pins?: { run: number; digest: string } | null } | null;
      /** A failed task's delivered result, accepted only in outline with a reason (the task's accept-proof). */
      acceptAnyway?: { action: string; run: number; returnTo: string } | null }) | null;
    /** The raw run record, under Details: its facts and the full record. */
    record: { build: number; href: string; facts: { label: string; value: string }[] } | null;
    /** The signed scope; null when none was filed. */
    intent: BrowserResultIntent | null;
    noRun: string | null;
    panel: BrowserResultPanel | null;
    notes: { author: string; at: string; note: string }[];
    /** One-workspace S5: what the agent says about its own work (decisions, assumptions, what it left undone, risks):
     * agent-written plain text, never a check, never a link. Empty lists: it didn't report them (said so, never "none").
     * Null: no finished build to report on. */
    agentReport?: import("./result-evidence-readers.js").AgentReport | null;
    /** The builder's self-check before handoff (builder-self-check.ts): base/main state, approved quick check result, and notes. */
    selfCheck?: import("./result-evidence-readers.js").SelfCheckView | null;
    /** One-workspace S5: words a signed-in person typed for this version, newest first, each with its author (`you`:
     * the viewer's own) and time. Only those: never planned scope, a reviewer's observation, or a note any other road filed. */
    youSaid?: { kind: "sent-back" | "to-agent"; author: string; you: boolean; at: string; note: string;
      /** The agent's question a reply answers: agent-written, shown outside the quote as the agent's. */
      question?: string | null }[];
  } | null;
};
type BrowserFailure = { kind?: "requirement" | "check" | "reason"; /** The stored run reason (e.g. "tool-denied"), when the server sends it. */ reason?: string; line: string; evidence: string | null; suggestion: string; link: { label: string; href: string } | null };
type BrowserRunChecks = { action: string; level: "quick" | "full"; returnTo: string };
/** One zone on a flow's canvas: its step, where it leads, and where it sits. */
export type BrowserFlowStage = {
  id: string; title: string; kind: "inbox" | "task" | "report" | "approval" | "check" | "pull-request" | "update" | "notify" | "sort" | "draft" | "request" | "email" | "tool" | "wait" | "subagent" | "send" | "choose" | "skill" | "done";
  zone: { x: number; y: number; w: number; h: number; color: string };
  instructions: string | null; planning: "auto" | "required" | "skip" | null; approver: string | null; message: string | null;
  skill?: { name: string; version?: string | null | undefined; inputs?: Record<string, string> | undefined } | undefined;
  /** An approval zone the flow's owner decides. */
  toOwner?: boolean;
  /** v87: a web request, an email, a project tool call. */
  request?: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; headers: Record<string, string>; body: string | null };
  email?: { to: string; subject: string; body: string };
  tool?: { server: string; name: string; args: string };
  close: boolean | null; script: string | null;
  /** v90: a script zone runs in an empty folder or a copy of the card's work; the answers its "goto:" line picks; the saved secrets it gets. */
  runIn?: "folder" | "copy"; routes?: { answer: string; to: string }[]; secrets?: string[];
  /** A sort zone: Jev's question, its answers and where each goes, how sure it must be to act alone, and what else it notes. */
  sort: { question: string; answers: { answer: string; means: string; to: string }[]; sureAt: number; notes: { id: string; kind: "score" | "yes-no"; question: string; levels: string[] | null }[] } | null;
  /** v91: a Wait zone waits for a reply to the card's email (onFail: no reply in time) or a set time; any other zone may have a time limit. */
  wait?: { for: "reply" | "time" | "hours"; minutes: number; from?: string | undefined; to?: string | undefined; timeZone?: string | undefined };
  /** A Pull request zone merges once checks pass (after a person approved), this way. */
  merge?: "squash" | "merge" | "rebase" | undefined;
  limit?: { minutes: number; to: string | null } | undefined;
  /** v92: the subagent who decides (an approval zone) or handles (a subagent zone) it. */
  subagent?: string | undefined;
  /** v96: a subagent zone sends what the subagent writes back to whoever asked. */
  reply?: boolean | undefined;
  /** A "Person chooses" zone's buttons: each one's words and the zone it leads to ("end" ignores the card). */
  options?: { label: string; to: string }[] | undefined;
  /** A Build zone in another project: its path. */
  repo?: string | undefined;
  /** v144: a script zone that starts a browser (Playwright's Chromium); it runs only once a person allows browser use for the flow. */
  browser?: true | undefined;
  /** A Build or Research zone that runs only for a request with one of its options on. */
  onlyWithOptions?: true | undefined;
  next: string | null; onFail: string | null;
};

/** One card: a piece of work, where it is, what it waits on, what zones said. */
/** After research, one of the report's items as the message numbered it, with its screenshot when it has one. */
export type BrowserFlowSentItem = { number: number; title: string; lines: string[]; source: string; url: string; image: { src: string; caption: string } | null };

export type BrowserFlowCard = {
  /** `entry`: the visit shown, which an answer names. */
  id: number; entry: number; title: string; description: string | null; stage: string; state: "active" | "done" | "cancelled";
  waiting: string | null;
  /** It waits because browser use isn't allowed for the flow (flow-browser.ts): the card offers Allow browser. */
  browserWait?: true;
  task: { id: string; href: string;
    /** Its running attempt's composer (steer-controls.ts), for an approver: what it takes, its controls, its note box. */
    composer?: { controls: BrowserAgentControls; steer: { action: string; run: number } | null } } | null; createdBy: string; updatedAt: string;
  canDecide: boolean; outputs: { stage: string; title: string; text: string }[]; history: { text: string; at: string }[];
  /** Where a trigger found it: a GitHub or Linear issue, another flow's card, a button, a schedule. */
  /** `proved` and `host` (v126): how an outside event's delivery was proved ("signed by Sentry", "unsigned") and its
   * link's host, always shown beside the link. */
  source: { kind: string; label: string; url: string | null; proved?: string; host?: string | null; shown?: string | null } | null;
  /** Who is responsible for it, who follows it, and whether the viewer does. */
  owner: string | null; watchers: string[]; watching: boolean;
  /** Owned by the viewer, followed by them, or waiting on their decision. */
  mine: boolean;
  /** What people said on it, oldest first; ownership changes read as history instead. */
  comments: { id: number; author: string; body: string; mentions: string[]; at: string }[];
  /** The latest sort: its short chip ("Bug · 94% · Now") and whether Jev was sure enough to act alone. */
  sorted: { chip: string; confident: boolean } | null;
  /** Waiting at a decision after a draft: the draft, which the person can edit before approving. */
  draft: { zone: string; title: string; text: string } | null;
  /** v91: when its Wait zone gives up or moves on, or its zone's time limit comes (shown in the viewer's own time). */
  deadline?: { at: string; label: string } | null;
  /** v92: a subagent's open question about this visit, and whether the viewer is the one asked. */
  question?: { id: number; from: string; question: string; options: { id: string; label: string }[]; askedOf: string; mine: boolean;
    /** v94: a tool call waiting for approval — why the subagent wants it, and why it needs approval. */
    call?: { why: string; rule: string } | null } | null;
  /** v92: what the subagent said when it handed this decision to a person. */
  handoff?: { from: string; note: string } | null;
  /** Waiting at a "Person chooses" zone: what was sent, its options and whether the viewer is the one who chooses. */
  choose?: { entry: number; title: string; summary: string; links: { label: string; href: string }[]; items?: BrowserFlowSentItem[]; person: string; mine: boolean; options: { choice: number; label: string }[]; reply: boolean } | null;
  /** What a "Send to me" (or an earlier choice) last sent the card's person. */
  sent?: { title: string; summary: string; links: { label: string; href: string }[]; items?: BrowserFlowSentItem[]; person: string; at: string; card?: import("./contracts/chat-card.js").ChatCard } | null;
  /** A finished card's steps as a Toolroll card (flow-result-card.ts), when no "Send to me" already showed them. */
  result?: import("./contracts/chat-card.js").ChatCard;
  /** v94: every tool call subagents made or asked to make on this card, oldest first: the receipts. */
  calls?: { id: number; who: string; words: string; state: string; outcome: string; why: string; result: string | null; at: string;
    /** v97: the subagent's id and the action that undoes this call, when a person can press Undo. */
    subagent?: number; undo?: string | null }[];
};

/** What starts cards in a flow on its own. */
export type BrowserFlowTrigger = {
  id: number; kind: string; words: string; name: string; detail: string; zone: string; zoneId: string; state: "active" | "paused" | "removed";
  /** It names no step of its own: its cards start wherever new ones do. */
  followsStart?: true;
  status: string | null; statusAt: string | null; failing: boolean;
  /** Where the status points a person (a plane review's long waits: Needs you). */
  statusLink: BrowserLink | null;
  button: { label: string; questions: string[] } | null;
  /** A webhook trigger: whether it can prove deliveries yet (Linear, Sentry and Vercel need their signing secret pasted).
   * v126: a webhook's sender (who signs it; "none" is the address alone), whether Toolroll makes its secret, and a
   * warning in words when anyone could add cards (unsigned) or any project could (a Sentry or Vercel webhook unscoped). */
  hook: { ready: boolean; needsSecret: boolean; sender: string | null; makesSecret: boolean; warning: string | null; readerNote: string | null;
    /** v126: deliveries turned away because too many were already held, until a person clears it, and how to resend them. */
    dropped: { count: number; since: string; resend: string } | null;
    /** v126: the Sentry or Vercel project (and Vercel team) it takes deliveries from; null: any the secret covers. */
    scope: { project: string | null; team: string | null } | null } | null;
  checkable: boolean;
  /** A button shared as a public form (its link works). */
  shared: boolean;
  /** A schedule's standing order (v115): the terms each run files, in words — shown on demand. */
  order?: string[];
};

/** SSO step-up state sent to the workspace: confirmed (fresh) or a confirm link. */
export type BrowserStepUp = { label: string; fresh: boolean; confirmHref: string };

/** A flow's canvas: zones, cards, and what this person may change. */
export type BrowserFlowView = {
  kind: "flow";
  workflowProject?: string;
  template?: { id: string; starts: string };
  editReadOnly?: string;
  /** v100: signed in with the identity provider, a step-up is that sign-in (confirmed, or a link to confirm), not a password. */
  stepUp?: BrowserStepUp;
  renewal?: { digest: string; words: string };
  flow: { id: number; name: string; project: string; revision: number; href: string; owner: string };
  /** Opens the lead's chat with a message about this flow started for the person to finish. */
  chatHref: string;
  triggers: BrowserFlowTrigger[];
  /** What adding a trigger needs to know: this project's GitHub repository, whether a Linear key is saved, the public webhook address, other flows to follow. */
  triggerSetup: {
    kinds: { kind: string; label: string }[]; githubRepo: string | null; linearKey: boolean; hooksBase: string | null; hooksPath: string;
    /** v89: whether Email inbox triggers can read mail (Settings → Email), and whose mailbox it is. */
    mailbox: string | null;
    otherFlows: { id: number; name: string; zones: { id: string; title: string }[] }[];
  };
  /** A button trigger to open straight away (?start=). */
  startTrigger: number | null;
  /** Who is looking: their name, for "mine", owning and @mentions. */
  me: string;
  /** Whether sort zones can run: an OpenRouter key is saved in Settings → AI providers. */
  sortReady: boolean;
  /** v92: the project's subagents, to staff zones with. */
  subagents?: { handle: string; label: string; name: string; working: boolean; href: string }[];
  /** v87: whether email is set up (Settings → Email), the names of this project's request secrets, and its tools with what each can do. */
  emailReady: boolean;
  requestSecrets: string[];
  tools: { name: string; about: string; functions: string[]; ready: boolean }[];
  /** The project's scripts: reusable steps a "Run a script" zone runs with no AI. */
  /** v90: each script's language, and the project file it runs instead of a body. */
  scripts: { name: string; about: string; body: string; timeoutMinutes: number; version: number;
    /** The content digest the panel showed: an approval of a held script carries it back. */
    digest: string; savedBy: string; savedAt: string; usedHere: string[]; language: "shell" | "python" | "node"; file: string | null;
    /** It came with an imported flow and waits for a person's approval before it runs. */
    held: boolean }[];
  start: string;
  stages: BrowserFlowStage[];
  /** What a person can switch for later runs (flow-options.ts), read-only here: each in the words it was approved in. */
  options?: { label: string; steps: string[]; line: string }[];
  cards: BrowserFlowCard[];
  selectedCard: number | null;
  /** Where the flow stands (v88): the live stream's nudge names it, and a page that already shows it doesn't read again. */
  live: string | null;
  canEdit: boolean;
  /** "Runs on its own" (flow-unattended.ts): the live grant, and whether this person can sign one (why not, when not). */
  unattended: {
    active: { until: string; untilWords: string; signedBy: string; budgetMicrousd: number | null; dailyRunCap: number | null; runsToday: number; words: string[]; covers: string[] } | null;
    canSign: boolean; problem: string | null; maxDays: number; scheduled: boolean; terms: { head: string[]; rules: string[] };
    /** The schedules a signature could cover: plain ones always, `optional` ones (outside content, said why) only when picked. */
    schedules: { id: number; words: string; optional: string | null }[]; schedulesDigest: string;
    /** The latest grant a change ended early (flow-unattended.ts unattendedViewOf): why and when. */
    ended?: { why: string; at: string } | null;
  };
  /** Browser use (flow-browser.ts browserViewOf): null when no zone says it starts a browser. */
  browser: {
    status: "allowed" | "ended" | "none"; words: string; signedBy: string | null; signedAt: string | null;
    zones: { zone: string; title: string; script: string; version: number; digest: string }[];
    terms: string[]; digest: string | null; problem: string | null;
    /** Whether this person may allow it here: an approver whose account reaches every project (as the route requires). */
    canApprove: boolean;
  } | null;
  approvers: string[];
  /** The projects a Build zone may work in: the flow's own first, then others the viewer can reach. */
  projects?: { path: string; name: string }[];
  /** What "Add step" offers, in groups (workflow-kinds.ts). */
  stepGroups?: readonly { id: string; label: string }[];
  kinds: { kind: BrowserFlowStage["kind"]; label: string; about: string; group?: string; needs?: string; defaults?: Partial<BrowserFlowStage> }[];
  colors: string[];
};

/** The Agents board's groups, in order (agents-board.ts). */
export type AgentGroupKey = 'needs-you' | 'working' | 'offline' | 'stuck' | 'done' | 'idle';
/** One agent: its task, project, last activity line, elapsed time and diff size. */
export type BrowserAgentRow = {
  fileOverlap?: string;
  runId: number; taskId: string; title: string; project: string | null; href: string;
  /** Its one line: what it is doing, its question, or why it ended; null when there is nothing the state chip doesn't say. */
  group: AgentGroupKey; label: string; line: string | null;
  /** The worker stopped answering. The attempt is still open, but a running timer would imply progress. */
  quiet: boolean;
  /** When it started, and when it ended (null: still running): the row counts the time between. */
  startedAt: string; endedAt: string | null;
  /** "3 files", "+12 −4 · 3 files"; null when nothing could be measured. */
  diff: string | null;
  agent: string;
};
type BrowserAgentQuestion = { id: number; key: string; text: string; action: string };
export type BrowserAgentControls = {
  send: "live" | "mailbox" | null; words: string;
  pause: { action: string; run: number; state: "pausing" | "paused" | null; requests: [string, string, string]; until: string | null } | null;
  stop: { action: string; run: number; label: string } | null;
};
export type BrowserLivePeek =
  | { kind: "note"; message: string; final: boolean }
  | {
      kind: "snapshot";
      stamp: string;
      oversized: boolean;
      empty: boolean;
      changed: { path: string; detail: string; href: string | null }[];
      deleted: { path: string; detail: string; href: string | null }[];
      added: { total: number; rows: { label: string; collapsed: boolean; count: number }[]; omitted: number };
      unchecked: { path: string; detail: string; href: string | null }[];
      partial: string | null;
      counts: { changed: number; deleted: number; added: number; unchecked: number };
    };

export type BrowserAgentDetail = BrowserAgentRow & {
  live: boolean;
  question: BrowserAgentQuestion | null;
  /** The live transcript's JSON window (/r/<run>?fragment=transcript); null when this console can't read it. */
  transcript: string | null;
  /** The live changes fragment (/r/<run>?fragment=peek) while it runs; the saved changes once it has finished. */
  peek: string | null;
  files: { path: string; added: number | null; removed: number | null }[];
  filesMore: number;
  /** Steer the running agent (POST /t/<task>/steer): null once it has finished. */
  steer: { action: string; run: number } | null;
  /** What this running attempt takes (steer-capabilities.ts): how a note reaches it (or why none does), Pause and
   * Stop for the exact run each names. Null when it is not running or this person may not act. */
  controls?: BrowserAgentControls | null;
  /** Cockpit E: this running attempt's checkout, proved to be on this machine — the cd command to copy, and where Show
   * in Finder posts. Absent off this machine, for a viewer, or once it ends. Nothing is ever launched in it. */
  /** `reveal` is null where Finder can't be asked (not a Mac): the path and the command stand alone. */
  checkout?: { path: string; cd: string; reveal: string | null } | null;
  /** Whether this person may reply or steer (an approver, outside the demo); a viewer sees the question but no composer. */
  canAct: boolean;
  /** The task, and once finished the run's own page (its result page when it built one). */
  taskHref: string; resultHref: string | null;
  /** The task this agent works on, as its page heads it: the status words, and its one action as a way to the task page's
   * tab that holds it (never a form here: the task page's own form is the one that acts). Null when it can't be read. */
  task?: { headline: string; sentence: string; tone: string; action: { label: string; href: string } } | null;
  /** Where this run opens on its task's page: a result → its Result tab at this run, a plan → the Plan tab, anything
   * else (a review, an attempt that isn't a result) → its own record. Null while it runs. */
  open?: { label: string; href: string } | null;
  /** The exact-run live room: updates, and a watch that keeps this person's pings quiet. */
  room: string;
  said: { tone: 'info' | 'error'; text: string } | null;
};
/** One run on the timeline: its role, and when it started and ended (null: still running). */
type BrowserLaneSegment = { runId: number; role: 'planner' | 'builder' | 'reviewer' | 'scout'; agent: string; startedAt: string; endedAt: string | null; outcome: string | null; href: string };
/** One task's row on the timeline: its runs in order, and the board's word for where it stands ('planning' before a build). */
type BrowserAgentLane = { taskId: string; title: string; project: string | null; href: string; group: AgentGroupKey | 'planning'; segments: BrowserLaneSegment[] };
/** The agent timeline (after the "Agent lanes" pattern): one row per task over a window ending now. */
type BrowserAgentLanes = {
  since: string; now: string;
  windows: { key: AgentLaneWindow; label: string; href: string; active: boolean }[];
  lanes: BrowserAgentLane[];
  /** Tasks in the window past the rows shown. */
  more: number;
  /** Every task in the window with a live run, not just the rows shown. */
  running: number;
};
export type AgentLaneWindow = '30m' | '2h' | '24h';

export type BrowserAgentsView = {
  kind: 'agents';
  groups: { key: AgentGroupKey; label: string; rows: BrowserAgentRow[] }[];
  /** The timeline above the board; empty lanes when nothing ran in the window but something did today; null when nothing ran in a day. */
  lanes?: BrowserAgentLanes | null;
  selected: BrowserAgentDetail | null;
  /** Shown when nothing is on the board. */
  empty: string | null;
  /** The Live grid (?view=live): every running agent's live output, watching only. */
  live?: boolean;
  /** The Finished group's window (?window=), 24 hours unless the address says otherwise. */
  window?: AgentLaneWindow;
  /** The computers that build (what /fleet showed), for a person with access to the whole installation; null otherwise. */
  computers?: BrowserComputers | null;
  /** Which model runs each phase (what /system showed), for a person with access to the whole installation. */
  phases?: BrowserAgentPhase[] | null;
  /** The rest of what /system showed: workspaces, the background service, notifications and external work. */
  system?: BrowserAgentsSystem | null;
  /** This person may open terminals (an installation-wide operator in a browser). */
  terminals?: boolean;
  /** What a computer act said, in fixed words (a retired computer, by the name the store knows). */
  computerSaid?: { tone: 'info' | 'error'; text: string } | null;
};

/** One computer that builds (a registered runner): what it is doing and what waits for it. */
export type BrowserComputer = {
  name: string; host: string; state: 'building' | 'idle' | 'offline'; capacity: number;
  /** Retired, listed only while tasks are still reserved for it. */
  retired: boolean;
  /** Its live builds this person may see; `hidden` counts the ones in projects they can't. */
  building: { taskId: string; title: string; href: string; project: string | null }[]; hidden: number;
  heardAt: string; registeredAt: string;
  /** The projects it takes work from, that this person may see. */
  projects: string[];
  /** The operator's note on its queue (display only). */
  note: string | null;
  /** Queued tasks reserved for it, that this person may see. */
  reserved: { id: string; title: string; href: string; project: string | null; taken: boolean }[];
};
export type BrowserComputers = {
  list: BrowserComputer[];
  /** Register, retire, move reserved work and notes: an approver in a browser session. */
  manage: boolean;
  /** The queue's revision, for a move (POST /queue/move). */
  queueRevision: number;
  /** Queued tasks no computer is reserved for. */
  shared: number;
};
export type BrowserAgentPhase = {
  phase: 'plan' | 'build' | 'repair' | 'review';
  /** The provider and model in words; null when it can't be worked out (`problem` says why). */
  model: string | null; problem: string | null;
  /** Where the choice comes from, in words ("Set for the whole installation by alex"). */
  source: string;
  /** This provider reports tokens, not dollars. */
  noDollars: boolean;
};
export type BrowserAgentsSystem = {
  workspaces: { name: string; branch: string; state: 'building' | 'free' | 'needs review' }[];
  /** The background service's latest run on the open project: running since `at`, or ended at `at`. */
  service: { running: boolean; at: string; built: number; broke: number } | null;
  outbox: number;
  external: { repo: string; state: string }[];
};

export type { SettingsBrowserView } from './browser/views/settings-types.js';
export type BrowserRoadmapView = {
  kind: 'roadmap';
  layout: 'board' | 'list';
  board: RoadmapBoardRead;
  selectedItem: RoadmapItemDetailRead | null;
  room: string;
  viewer?: string;
  query: { q: string; repo: string | null; archived: boolean };
};

export type BrowserRoadmapItemView = {
  kind: 'roadmap-item';
  detail: RoadmapItemDetailRead;
  room: string;
  viewer?: string;
};

type BrowserArchiveRow = {
  id: string;
  title: string;
  href: string;
  project: string | null;
  by: string;
  byKind: 'person' | 'tidy';
  reason: string;
  at: string;
  age: string;
  restore: { action: string; returnTo: string } | null;
};

/** Archive ("/archive"): put-away tasks (done with it, distinct from Roadmap) with search, reason, who/when, and Restore. */
export type BrowserArchiveView = {
  kind: 'archive';
  q: string;
  project: string | null;
  projects: { key: string; label: string; href: string; active: boolean }[] | null;
  totalCount: number;
  rows: BrowserArchiveRow[];
  pages: { first: string | null; next: string | null };
  putAway: BrowserLink | null;
};

export type BrowserView =
  | BrowserTasksView
  | BrowserTaskView
  | BrowserArchiveView
  | BrowserProjectsView
  | BrowserResultView
  | BrowserFlowView
  | BrowserAgentsView
  | BrowserHomeView
  | BrowserSearchView
  | BrowserWorkView
  | BrowserRoadmapView
  | LibraryView | LibraryItemView
  | BrowserRoadmapItemView
  | { kind: "whats-new"; view: import("./whats-new.js").WhatsNew }
  | SettingsBrowserView
  | ExtraBrowserView;

export type BrowserFocusTask = {
  id: string;
  executionId: string;
  title: string;
  /** The task's live room while its status can still move under the reader (live-task.tsx): the page reads itself
   * again on its change; null once nothing more is coming (done, cancelled, or an approval form open). */
  live: { room: string } | null;
  approvalDigest: string;
  planState: string;
  journey: JourneyStep[] | null;
  assignment: { rootId: string; card: import('./assignment-presentation.js').AssignmentCard } | null;
  assignmentSentence: string | null;
  resultHref: string | null;
  status: import('./workspace-projection.js').DisplayStatus;
  hideStatusAction: boolean;
  liveRunId: number | null;
  dispatch: import('./dispatch.js').DispatchDiagnosis | null;
  receipt: BrowserCompletionReceipt | null;
  checkProgress: import('./store.js').CheckProgress | null;
  control: BrowserTaskControl;
  agentsStrip: { unreadable: boolean; summary: string; taskId: string } | null;
  milestoneProgress: import('./task-projection.js').MilestoneProgressView[] | null;
  planRevisions: BrowserPlanRevisionLedger | null;
  approval:
    | null
    | { kind: 'finish-chat'; folded: boolean }
    | { kind: 'review-link'; href: string; folded: boolean }
    | { kind: 'revision-problem'; problem: string; taskHref: string; folded: boolean }
    | { kind: 'consent-closed'; title: string; why: string; href: string; actionLabel: string; folded: boolean }
    | { kind: 'unresolved-profile'; note: string; taskHref: string; folded: boolean }
    | { kind: 'sheet'; action: string; digest: string; nonce: string; returnTo: string; sheet: BrowserPlanSheet; passwordless: boolean; folded: boolean };
  history: BrowserFamilyHistory | null;
  decisions: {
    id: number;
    question: string;
    recap: string;
    linkOnly: boolean;
    href: string | null;
    card: BrowserDecisionCard | null;
  }[];
  previousResult: BrowserCompletionReceipt | null;
  publication: {
    prNumber: number | null;
    prUrl: string | null;
    state: string;
    lastCheckState: string | null;
  } | null;
};

export type BrowserWorkspace = {
  /** Settings → Advanced: false when this person's pages leave out advanced entry points (absent: shown). Display only. */
  advanced?: false;
  /** The one Needs-you count (tasks only) with its scope: the Tasks list's own count for the project in view (`scope`,
   * a project path) or every project (null), its words ("5 need you in payments-api") and the list it opens. */
  needsYou?: { count: number; saturated: boolean; scope: string | null; label: string; href: string };
  /** The same Needs-you count for each project (`path` null: work with no project), from the same work index totals. */
  needsYouByProject?: { path: string | null; count: number }[];
  /** Who else works here, on a page that shows it (Work's team filter, a task's hand-off), so its first render already
   * has them (the presence read keeps it current): this person, the active accounts, and the owners known now (a task
   * page: its own). Only where more than one account is active. Display only. */
  presence?: { me: string; accounts: string[]; owners: Record<string, string | null> };
  version: 1; path: string; title: string; user: string; csrf: string; sensitive: boolean;
  /** True when this page may replace another without a document load (docs/plans/live-pages-and-home.md A1.1): the server
   * sets it on every workspace it sends; absent (an older server, a fixture) is false. */
  inPlace?: boolean;
  /** What the app runs for this page in place of a page script (docs/plans/task-page-in-app.md): data, a closed list.
   * Present only when the app covers the page's whole script; the document then ships no page script string. */
  work?: readonly PageWork[];
  /** This document ships a page script string (set on a document load only). Its listeners live as long as the
   * document, so the app never changes pages in place from it, and never runs `work` in it. */
  scripted?: boolean;
  /** Passwordless is on for this signed-in browser: ceremony password fields are left out (docs/plans/passwordless.md). */
  passwordless?: boolean;
  /** Fast-mode acts currently authorized for this exact browser session + transport (`fastOwnerMay` in `serve.ts`). */
  fastActs?: readonly string[];
  /** Signed in with the identity provider: step-up status (confirmed or confirm link) for workspace forms. */
  stepUp?: BrowserStepUp;
  /** Easy start: local owner with no password yet — href to /password/set carrying this page on. */
  localStepUp?: string;
  /** The session's open project (its path), or null: the sidebar's project picker names it. */
  openProject?: string | null;
  /** The settings frame's breadcrumb ("Settings / <page>"; settings-kit.ts): the header shows it as links. */
  crumbs?: { label: string; href: string | null }[];
  /** What this person named their lead (Settings → Lead): the chat header and every lead message say it. */
  leadName?: string;
  refreshUrl: string; receipt: { request: string; received: boolean } | null;
  /** Server workspace revision (`v1:<n>`) at or before every fact in this snapshot; compared against `/live` anchors. */
  liveRevision?: string;
  projects: BrowserProject[]; crew: BrowserCrewItem[]; crewTruncated: boolean;
  /** The sidebar's project states; absent on a sensitive page. The summary room keeps them current. */
  projectStates?: BrowserProjectState[];
  /** Cockpit B2: this session's remembered password — minutes left, and where Forget posts. Absent unless it is
   * live on a direct local request; never on a sensitive page. */
  fresh?: { minutes: number; forget: string };
  /** The most-used subscription window, for an operator; absent for everyone else and on a sensitive page. */
  usage?: BrowserUsageChip;
  conversation: BrowserConversation | null;
  canConfigureLead?: boolean;
  team?: TeamSnapshot;
  focus: BrowserFocusTask | null;
  result: { runId: number; panel: BrowserResultPanel; completion: BrowserCompletionForm | null } | null;
  catchUp?: BrowserCatchUpBrief | null; controls?: BrowserChatControls | null; notices: string[];
  navigation: BrowserNavigationItem[];
  sharedThreadsHref?: string;
  /** This person's recent project and task conversations (v77), newest first. */
  chats?: BrowserChatLink[];
  view?: BrowserView | null;
  /** A live page (Inbox, System…) reads itself again this often; forms being edited are kept. */
  refreshSeconds?: number;
  /** Providers whose sign-in stopped working: their work waits (one per provider). */
  signIn?: BrowserSignIn[];
  /** A demo database: the notice that says so, scrolling with the page (`short`: its one line on a phone). */
  demo?: { text: string; short: string };
  /** A newer Toolroll exists: a quiet notice for an operator, until they dismiss this version. */
  update?: BrowserUpdateNotice;
  /** Running Node's SQLite lacks the WAL-reset fix: a quiet dismissible warning for an operator. */
  nodeSqlite?: BrowserNodeSqliteNotice;
  /** Chat's first run, until the first Ready result: the three steps and first tasks to try. */
  firstRun?: BrowserFirstRun;
  /** Chat, after the first Ready result until put away: use it from the phone. */
  phone?: BrowserPhoneCard;
  /** Easy-start C2: this tab's mutation key is from an earlier Toolroll start (or it has none): it reads, but needs to
   * reconnect before it can change anything (the password again, or `toolroll open` for a local owner). */
  reconnect?: { kind: 'password'; href: string } | { kind: 'command'; command: string };
};

/** Home ("/", docs/plans/live-pages-and-home.md B1): the heading said once, one quiet line for what runs and waits, what
 * needs this person grouped by what is asked (each group with its exact count), the selected one open beside the list,
 * and the lead's last message above the message box. With nothing waiting: what runs and what finished today. */
export type BrowserHomeView = {
  kind: 'home';
  /** "19 tasks need you", "Nothing needs you", read from the same total as the rail's count. */
  say: string;
  /** The project in view (a path) or every project (null), and the project filter's choices (null with one project). */
  project: string | null;
  scopes: { key: string; label: string; href: string; active: boolean }[] | null;
  /** The work index totals, each with the Tasks list it opens. */
  counts: { key: 'needs' | 'running' | 'queued' | 'finished'; label: string; value: number; href: string }[];
  /** What needs you, by what is asked, in this order: release, approve, answer, flow, wrong, review, setup, other
   * (anything none of the others fits; docs/plans/home-other-asks.md). `count` is the exact total for that ask, past the
   * rows listed. */
  groups: { key: BrowserHomeAsk; label: string; count: number; rows: BrowserHomeRow[] }[];
  /** What runs, then what waits its turn. */
  working: BrowserHomeRow[];
  /** What was completed today: the exact figure, the newest rows, and the list that has them all. */
  finishedToday: { count: number; rows: BrowserHomeRow[]; href: string };
  newTask: string;
  /** The lead's message box, where chat is allowed for this person: a POST to /chat in this scope. */
  ask: { project: string | null; placeholder: string } | null;
  /** The lead's last message in this person's main thread, as one plain line that opens the chat; null when there is
   * none or this person may not read that thread. */
  lastLead: { text: string; age: string; href: string } | null;
  empty: { title: string; text: string } | null;
  /** While the first run is open (no first result yet): the welcome's address, linked as Finish setup. */
  setup?: string | null;
};
/**
 * Work ("/", the one-workspace plan S2a): the Tasks list and what needs you on one screen, the selected task beside it.
 * `list` is the Tasks list's own view for this address (its rows, segments, project filter and pages); `needs` is every
 * ask Home admitted (tasks, held publications, flow cards, setup steps), grouped Decide / Review / Unblock with exact
 * counts, listed above Running, Queued and Done in the All and Needs you views. The selected task (`?task=`) is never
 * part of this read: the page reads it through the task's own page (`/t/:id`), which admits it on its own.
 */
export type BrowserWorkView = {
  kind: 'work';
  list: BrowserTasksView;
  /** Each group's exact count, and the rows of it that are no task of the list (a held release, a flow card, a setup
   * step); the group's task rows are the list's own rows that carry `need`. */
  needs: { key: WorkNeedsGroup; label: string; count: number; rows: BrowserHomeRow[] }[];
  /** Every row that waits on this person in view: tasks and the asks that aren't tasks. */
  needsCount: number;
  /** Linked tasks as one item, first (for-you.ts); absent when none are linked. Its `count` is then the figure shown. */
  forYou?: import('./for-you.js').ForYouView;
  /** The project in view (a path) or every project (null), and its name ("All projects"). */
  project: string | null;
  projectName: string;
  /** While the first run is open (no first result yet): the welcome's address. */
  setup: string | null;
  /** No task at all yet: what to do first. */
  empty: { title: string; text: string } | null;
  /** Per-device Appearance opt-in for "Swipe to decide" deck mode (omitted when off). */
  swipeDecide?: true;
  /** Deck mode active (`/?view=deck`, omitted otherwise). */
  deck?: true;
};
/** Work's three Needs-you groups, in order. */
export type WorkNeedsGroup = 'decide' | 'review' | 'unblock';
/** What a waiting row asks (work-index.ts WorkAskGroup), plus a flow card waiting on you and a first-run step. */
export type BrowserHomeAsk = 'release' | 'approve' | 'answer' | 'flow' | 'wrong' | 'review' | 'setup' | 'other';
export type BrowserHomeRow = {
  blocker?: { count: number; tasks: string[]; reason: string };
  /** Preview only. A plan is reviewed through the existing task controls. */
  plan?: Pick<import("./decide-deck-types.js").DecideCard, "summary" | "facts">;
  /** A task row's family id; a row that isn't a task is namespaced (`release:<task>`, `flow:<card>`, `setup:<step>`). */
  id: string; title: string; href: string; project: string | null; age: string;
  /** When it began waiting, as ISO time (the moment `age` counts from); absent when unknown. Newest / Oldest first sorts by it. */
  at?: string;
  /** Which list it is in: it needs you, it runs, it waits its turn, or it finished. */
  state: 'needs' | 'running' | 'queued' | 'done';
  /** What it asks of you (its group), or null when it doesn't wait on you. */
  ask: BrowserHomeAsk | null;
  /** Work's group for a waiting row (the Tasks list's own Decide / Review / Unblock for a task; absent elsewhere). */
  group?: WorkNeedsGroup;
  /** Why, in one short line: only a row where something went wrong. */
  reason: string | null;
  /** One line: what it asks, or what the agent is doing now. */
  line: string | null;
  /** The one act that resolves it (a link), or null. A release, a flow card or a setup step is never acted on at
   * Home: its one link opens its own page. */
  action: { label: string; href: string } | null;
  /** Fetch this decision's full options before answering. Older clients still open the question. */
  confirmDecision?: number;
  /** A question with only reversible choices. */
  question: { id: number; text: string; recap: string; agent?: string | null; options: { id: string; label: string; consequence: string; recommended: boolean }[] } | null;
  /** Untrusted agent-reported text isolated in an attributed quote block (never title or Toolroll copy). */
  agentQuote?: { attribution: string; text: string; count?: number } | null;
};

/** Search ("/search"): the places and the tasks in view that match the words; the ⌘K menu's "See all results". */
export type BrowserSearchView = {
  kind: 'search';
  q: string;
  tasks: { id: string; title: string; href: string; project: string | null; age: string; chip: { word: string; tone: '' | 'needs' | 'ask' | 'live' | 'done' | 'failed' }; archived: boolean }[];
  /** More tasks exist than were read: the Tasks list has them all. */
  truncated: boolean;
  /** This person's Direct Chat turns and titles that match the words (direct-chat-search.ts); absent when none do. */
  directChats?: { threadId: string; title: string; snippet: string; matched: 'title' | 'prompt' | 'reply'; href: string; project: string }[];
};

/** `sandbox`: the demo command, offered beside the sign-in command while no agent is signed in. `intro`: how it works,
 * once, above the composer with the suggestions. `lead`: the one line saying what runs the lead, and where to change it.
 * `recheck`: while no agent is signed in, where the page asks again on its own. */
export type BrowserFirstRun = { steps: FirstRunStep[]; suggestions: FirstTaskSuggestion[]; sandbox: string | null;
  intro?: string; lead?: { words: string; href: string } | null; recheck?: string | null;
  detectedAgents?: BrowserFirstRunAgentsSummary | null };

/** After the first Ready result: the phone, through a chat app or the console over Tailscale. `tailnet.restart`: the
 * command that makes the console listen beyond this computer, when it doesn't yet. */
export type BrowserPhoneCard = { chatApps: { label: string; href: string }[]; tailnet: { address: string; restart: string | null } | null; dismissHref: string };

/** The console's update notice: neutral, never the accent — an update does not need a person. */
export type BrowserUpdateNotice = { version: string; security: boolean; href: string; dismissHref: string };

/** Unpatched Node SQLite warning in the console: neutral, dismissible per Node+SQLite version. */
export type BrowserNodeSqliteNotice = { sqlite: string; key: string; message: string };

/** A provider's sign-in pause, as the console shows it: the plain reason,
 * what to run, and the one action that resumes its work. */
export type BrowserSignIn = { provider: string; title: string; command: string; detail: string; resumeLabel: string; resumeHref: string };

/** Safe inside a script[type=application/json] element. JSON escaping alone
 * does not stop the HTML parser from closing that element at </script>. */
export const BROWSER_CREW_LIMIT = 40;
export type BrowserCrewOptions = { evidenceRoot?: string; limit?: number; project?: string | null };

/** A bounded recent family list. The caller supplies its already admitted
 * access; an optional project can only narrow it. Admission and family grouping
 * happen before the SQL limit and before reading questions or saved evidence. */
export function browserCrewOf(store: Store, now: Date, access: WorkSummaryAccess, options: BrowserCrewOptions = {}): {
  crew: BrowserCrewItem[]; crewTruncated: boolean;
} {
  const project = options.project ?? null;
  if (project !== null && access.repos !== null && !access.repos.includes(project)) return { crew: [], crewTruncated: false };
  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(BROWSER_CREW_LIMIT, Math.floor(options.limit!))) : BROWSER_CREW_LIMIT;
  const page = workIndexPage(store, now, access, { limit, project, ...(options.evidenceRoot === undefined ? {} : { root: options.evidenceRoot }) });
  return browserCrewFromIndex(page);
}

/** Navigation input must already be admitted by the caller. No extra project
 * discovery belongs in a browser projection. Keep exact paths in every link. */
export function browserProjectsOf(projects: readonly { name: string; path: string }[]): BrowserProject[] {
  const seen = new Set<string>();
  return projects.flatMap(project => {
    if (seen.has(project.path)) return [];
    seen.add(project.path);
    return [{ name: project.name, path: project.path, href: `/?project=${encodeURIComponent(project.path)}`,
      knowledgeHref: `/settings/knowledge?repo=${encodeURIComponent(project.path)}` }];
  });
}

export function browserNavigationOf(path: string, needsYou = 0, needsYouLabel?: string): BrowserNavigationItem[] {
  const pathname = path.split('?')[0]!.split('#')[0]!;
  const under = (...roots: string[]) => roots.some(root => pathname === root || pathname.startsWith(`${root}/`));
  const agents = under('/agents', '/flows', '/recipes', '/kits', '/routines', '/peek', '/term', '/fleet', '/runs', '/settings/lead/subagents');
  return [
    { label: 'Home', href: '/', active: pathname === '/' || under('/tasks', '/t', '/r', '/review', '/d', '/activity', '/morning', '/roadmap', '/archive'),
      ...(needsYou > 0 ? { count: needsYou, ...(needsYouLabel === undefined ? {} : { countLabel: needsYouLabel }) } : {}) },
    { label: LIBRARY_LABEL, href: '/library', active: under('/library', '/canvas') },
    { label: 'Chat', href: '/chat', active: under('/chat', '/direct-chats') },
    { label: 'Agents', href: '/agents', active: agents },
    { label: 'Settings', href: '/settings', active: !agents && under('/settings', '/spend', '/mode', '/people', '/ledger', '/menu', '/system') },
  ];
}

/** One "Can I merge?" act, as the task page's form for it (server/merge-ready-view.ts builds it). */
export type MergeReadyAct =
  | { kind: "run-checks"; action: string; level: "quick" | "full"; returnTo: string }
  | { kind: "retry" }
  | { kind: "fix"; action: string; note: string; batch: string; source: string; request: string; returnTo: string; buildNow?: boolean };
/** The task page's "Can I merge?" panel. */
export type MergeReadyView = {
  answer: "yes" | "no" | "not-yet" | "merged"; sentence: string;
  rows: { key: string; label: string; mark: "yes" | "no" | "waiting" | "unknown" | "note" | "skip"; say: string; act: MergeReadyAct | null }[];
};

export type { PageWork } from './page-work-contract.js';
