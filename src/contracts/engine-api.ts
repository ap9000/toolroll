/**
 * The engine API (solo-workbench plan v2, A0): the JSON a non-browser client (the Rust terminal workbench) and the web
 * read from the console, one schema per response. Every route here is a row of its own in server/route-table.ts,
 * admitted exactly as the page it mirrors; these schemas say only what is sent.
 *
 * Like the console's other JSON (console-api.ts), each response is checked as it is sent and a disagreement is reported,
 * never refused. Objects are strict at the top (a field the client doesn't know is a contract change, made here on
 * purpose) and the fixtures in test/fixtures/engine-api/ are parsed by these schemas in engine-api.test.ts, so the Rust
 * side can hold the same files.
 *
 *   GET  /agents/live/run/<id>       a run's LiveSession window (liveSessionWindow)
 *   GET  /agents/live/thread/<id>    a Flexible thread's LiveSession window with its facts (liveSessionWindow + thread):
 *                                    its owner's only
 *   GET  /agents/live/thread/<id>/diff  what a Flexible thread changed since it started, or one file's hunks with ?file=
 *                                    (resultDiff, resultDiffFile: `task` is the thread, `run` its latest turn): its owner's only
 *   GET  /agents/live/threads        the person's own Flexible threads, as the work list shows them, and whether
 *                                    interactive agent threads are on (liveThreads)
 *   GET  /work/rows                  the Work list's rows and Needs-you groups (workRows)
 *   GET  /t/<task>/steps             a task's step cards (stepCards)
 *   GET  /t/<task>/conversation[?before=]  a task and its revisions as one conversation, newest page first (taskConversation)
 *   GET  /t/<task>/approval          the approval waiting on a task, as the task page's approval form carries it, its
 *                                    yes posted to POST /t/<task>/approve as the page's form is (approvalCard)
 *   GET  /t/<task>/diff              a result's changed files, or one file's hunks with ?run=&file= (resultDiff, resultDiffFile),
 *                                    or lines of that file around its hunks with ?run=&file=&from=&count= (resultDiffContext)
 *   POST /login/once                 a local-owner one-time link redeemed for a terminal client (linkRedemption)
 *   GET  /engine/hello               the handshake: this build and the contract's digest (hello)
 *   GET  /engine/whats-new[?before=0.9.202]  user-facing updates by version, newest first (whatsNew)
 *   GET  /engine/agents              the coding agents on this computer and who the first task goes to (agents)
 *   GET  /engine/models              the installation's planner, builder and reviewer and what each may be (models)
 *   GET  /engine/automations         the flows the caller can see, as the web /flows list groups them (automations)
 *   GET  /engine/projects            the projects the caller can see, and the repositories on the server's disk it could
 *                                    add, for an approver signed in through a browser or this computer's session (projects)
 *   GET  /term/state                 this session's live terminals (termState): the browser's Live page reads it too
 *   POST /term/start                 start one (termStarted); a take-over names its task and build (solo-workbench T4)
 *                                    and attaches through the console's one WebSocket, GET /term/<id>/socket
 *
 * engineJsonSchemas is every schema here as JSON Schema; scripts/gen-client-models.mjs generates the Rust and Swift
 * models and their contract-digest.txt from it, and engine-api.test.ts holds them to this contract's digest.
 */

import { setupSnapshot, taskSetup } from "./task-setup.js";
import { chatUpdate, resolvedSetup, setupSignals, alternativeCosts } from "./workflow-draft.js";
import { createHash } from "node:crypto";
import { planBriefSchema } from "./plan-brief.js";
import { z } from "zod";
import { CrewKindSchema } from "./crew.js";
import { versionPattern, type NoteText, type WhatsNew } from "../whats-new.js";
import { chatCardSchema } from "./chat-card.js";
import { parseContract, type ContractIssue } from "./contract.js";
import { PROVIDER_ID_VALUES } from "./provider.js";
import { FINDINGS_MAX } from "./review-findings.js";
import { sessionViewSchema } from "./session-view.js";
import {
  ROADMAP_COLUMN_ROLES,
  ROADMAP_CREATED_VIA,
  ROADMAP_DEP_KINDS,
  ROADMAP_DISPLAY_PROPERTIES,
  ROADMAP_EVENT_KINDS,
  ROADMAP_GROUPING_VALUES,
  ROADMAP_ORDERING_VALUES,
  ROADMAP_PROVENANCE,
  ROADMAP_SUBGROUPING_VALUES,
  ROADMAP_QUEUE_APPROVALS,
  ROADMAP_QUEUE_BUILD_STATES,
  ROADMAP_QUEUE_EFFORTS,
  ROADMAP_QUEUE_TIERS,
  ROADMAP_TASK_PR_STATES,
  ROADMAP_TASK_RELATIONS,
} from "../roadmap-types.js";
import {
  DECIDE_ACT_KINDS,
  DECIDE_AUTH_KINDS,
  DECIDE_CARD_KINDS,
  DECIDE_CARD_SOURCES,
  DECIDE_CHIP_TONES,
  DECIDE_CHOICE_TONES,
  DECIDE_PROMPT_KINDS,
  DECIDE_SWIPE_BLOCK_CODES,
} from "../decide-deck-types.js";

/** Bumped on a change a client must know about; the client sends nothing, it checks this. */
export const ENGINE_API_VERSION = 1 as const;
const version = z.literal(ENGINE_API_VERSION);
const iso = z.string();

// ---- LiveSession --------------------------------------------------------------------------------------------------

/**
 * What a live window shows (live-records.ts LiveRecord, live-children-read.ts ChildView): the run's own records, or its
 * subagents' with their stream number `s`. Sanitised and re-redacted on the server; display, never evidence.
 */
const liveRecordSchema = z.union([
  z.object({ k: z.literal("open"), at: iso, detail: z.enum(["base", "commands"]), s: z.number().int().optional() }),
  z.object({ k: z.literal("start"), at: iso, s: z.number().int().optional() }),
  z.object({ k: z.literal("progress"), at: iso, t: z.array(z.string()), s: z.number().int().optional() }),
  z.object({ k: z.literal("reviewer"), at: iso, t: z.array(z.string()), s: z.number().int().optional() }),
  z.object({ k: z.literal("say"), at: iso, t: z.array(z.string()), s: z.number().int().optional() }),
  /** A thread's only: what the person said (their own message, cleaned), never the agent's words. */
  z.object({ k: z.literal("you"), at: iso, t: z.array(z.string()) }),
  z.object({ k: z.literal("step"), at: iso, id: z.string(), kind: z.string(), target: z.string().optional(), webSearch: z.literal(true).optional(), once: z.literal(true).optional(),
    why: z.string().max(120).optional(), item: z.number().int().min(1).max(12).optional(), s: z.number().int().optional() }),
  z.object({ k: z.literal("done"), at: iso, id: z.string(), ok: z.boolean().nullable(), out: z.array(z.string()).optional(), s: z.number().int().optional() }),
  z.object({ k: z.literal("cut"), at: iso, s: z.number().int().optional() }),
  z.object({ k: z.literal("cap"), at: iso.optional(), s: z.number().int().optional() }),
  z.object({ k: z.literal("child"), s: z.number().int(), at: iso.optional(), parent: z.string().nullable(), via: z.number().int().optional(), desc: z.string().optional() }),
  z.object({ k: z.literal("end"), s: z.number().int(), at: iso.optional(), ok: z.boolean().nullable() }),
  z.object({ k: z.literal("over") }),
]);

/** One live session: a run today, a Flexible thread later (same window, cursor and room). */
export const liveSessionRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), id: z.number().int().positive(), task: z.string().nullable() }),
  z.object({ kind: z.literal("thread"), id: z.string().regex(/^[0-9a-f]{32}$/), task: z.null() }),
]);

const hex32 = z.string().regex(/^[0-9a-f]{32}$/);
export const SESSION_PROCESS_LIMIT = 16;
const count = z.number().int().nonnegative();
export const sessionInfoSchema = z.strictObject({
  version,
  run: z.number().int().positive().optional(),
  threadId: hex32.optional(),
  live: z.boolean(),
  provider: z.string().max(64).optional(),
  model: z.string().max(512).optional(),
  effort: z.string().max(16).optional(),
  requestedEffort: z.string().max(16).optional(),
  startedAt: iso.optional(),
  finishedAt: iso.optional(),
  elapsedMs: count.optional(),
  latestTurnOnly: z.literal(true).optional(),
  tokensIn: count.optional(),
  tokensOut: count.optional(),
  cacheRead: count.optional(),
  cacheWrite: count.optional(),
  costUsd: z.number().nonnegative().optional(),
  coveredByPlan: z.literal(true).optional(),
  providerSessionId: z.string().max(256).optional(),
  project: z.string().max(256).optional(),
  folder: z.string().max(1024).optional(),
  branch: z.string().max(256).optional(),
  access: z.string().max(512).optional(),
  network: z.enum(["open", "allowlist"]).optional(),
  processes: z.array(z.strictObject({
    pid: z.number().int().min(2),
    group: z.boolean(),
    cpuPercent: z.number().nonnegative().optional(),
    rssBytes: count.optional(),
  })).max(SESSION_PROCESS_LIMIT).optional(),
  moreProcesses: z.literal(true).optional(),
});
export type SessionInfo = z.infer<typeof sessionInfoSchema>;

const flexibleLevelSchema = z.enum(["supervised", "auto", "full"]);
/** Where an answer to a thread agent's request stands (flexible-answers.ts): waiting for the person, on its way, sent,
 * confirmed, not sent, couldn't be confirmed, or withdrawn (its turn or agent ended first). */
const answerStateSchema = z.enum(["pending", "decided", "sending", "sent", "delivered", "not-sent", "uncertain", "withdrawn"]);
/** One request of a thread's agent, as its owner is shown it: the card exactly as recorded (its digest is what an answer
 * names), where its answer stands, and whether it can be answered from this console now. Agent text is already
 * cleaned; a client cleans again before drawing. */
const threadQuestionSchema = z.object({
  request: hex32,
  kind: z.enum(["permission", "question"]),
  title: z.string(),
  /** Every line of what an allow would allow (a command's every line, a file change's whole change, anything else's
   * full input), or a preview and the reason it can't all be shown. */
  detail: z.string().nullable(),
  /** The agent's tool, as the card is bound to it (with the digest of its whole input, inside `digest`). */
  tool: z.string().nullable(),
  /** Whether the card shows the whole request. False: it can't be allowed from a card, only denied. */
  complete: z.boolean(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  state: answerStateSchema,
  answerable: z.boolean(),
  /** A question's parts (empty for a permission): each part's id, its words, and the options offered. */
  parts: z.array(z.object({ id: z.string(), question: z.string(), options: z.array(z.string()) })),
});
/** Optional preparation for attach mode. Facts only: none of these fields authorizes launch or attachment.
 * Omitted runtime means the legacy stream-json runtime. No raw terminal bytes belong in LiveRecord. */
export const threadTerminalSchema = z.strictObject({
  available: z.boolean(),
  launch: hex32,
  generation: z.number().int().positive(),
  lifecycle: z.enum(["starting", "live", "stopping", "exited", "unresolved"]),
  viewing: z.enum(["detached", "viewing"]),
  control: z.enum(["none", "self", "other"]),
  protocol: z.literal(1),
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(2).max(500),
});

/** A Flexible thread's facts beside its window: its level, its agent, its current turn and that turn's cost so far (null
 * until a call is charged; `costBasis` says how sure), and that turn's questions. */
export const threadFactsSchema = z.object({
  /** A digest of these facts: sent back as `known=`, an unchanged thread's window comes without them. */
  version: z.string().regex(/^[0-9a-f]{16}$/),
  title: z.string(),
  project: z.string().nullable(),
  level: flexibleLevelSchema.nullable(),
  agent: z.object({ provider: z.string(), model: z.string() }).nullable(),
  turn: z.object({ seq: z.number().int(), status: z.string(), costUsd: z.number().nullable(), costBasis: z.enum(["measured", "estimated", "unknown"]).nullable(),
    /** Toolroll's own words for how the turn ended when it didn't simply finish (interrupted, unknown, withdrawn). */
    endWords: z.string().optional(),
    /** How the turn is billed: the person's plan (`subscription`) or a key. */
    billing: z.enum(["subscription", "api-key"]).optional() }).nullable(),
  questions: z.array(threadQuestionSchema),
  runtime: z.enum(["stream-json", "interactive"]).optional(),
  terminal: threadTerminalSchema.optional(),
  /** Ended (End is final): Toolroll's words for it, and whether its agent's stop is still being verified. */
  ended: z.object({ words: z.string(), stopPending: z.boolean() }).optional(),
  /** Its latest Ship, in Toolroll's words (absent before its first). */
  ship: z.object({ seq: z.number().int(), state: z.string(), words: z.string() }).optional(),
});

/** `GET /agents/live/<kind>/<id>?file=main|sub&cursor=`: one window of the session's records. `room` is the live room
 * (GET /live?room=) that says when to read again; `cursor` is opaque state, never permission. A thread's window also
 * carries its facts (`thread`), unless the read named their current `version` as `known=` (then they're unchanged and
 * left out); a run's never does. A thread's read holding both `cursor=` and `known=` may add `wait=1`: when nothing
 * moved, the console answers at the thread's next change (or after about 20 s) instead of at once. */
export const liveSessionWindowSchema = z.object({
  version,
  session: liveSessionRefSchema,
  room: z.string(),
  live: z.boolean(),
  file: z.enum(["main", "sub"]),
  window: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), records: z.array(liveRecordSchema), cursor: z.string(), restarted: z.boolean(), earlier: z.boolean(),
      quarantined: z.number().int(), skipped: z.number().int(), more: z.boolean() }),
    /** `off`: the run isn't this computer's (its records live where it runs); `missing`/`unavailable`: no readable file. */
    z.object({ ok: z.literal(false), reason: z.enum(["missing", "unavailable", "off"]) }),
  ]),
  thread: threadFactsSchema.optional(),
});

/** `GET /agents/live/threads`: the person's own Flexible threads (newest first), each one more live session in the work
 * list: its title, project, level, whether its agent is running, how many questions wait on them, its turn's cost. */
export const liveThreadsSchema = z.object({
  version,
  /** Whether interactive agent threads are on (Settings → General): off, the list still has the threads already made. */
  on: z.boolean().optional(),
  threads: z.array(z.object({ id: hex32, title: z.string(), project: z.string().nullable(), level: flexibleLevelSchema.nullable(), live: z.boolean(), waiting: z.number().int(),
    costUsd: z.number().nullable(),
    /** Its latest turn's state (null before its first), whether it ended (End is final), and whether its agent's stop
     * is still being verified. */
    turn: z.string().nullable(), ended: z.boolean(), stopPending: z.boolean(),
    /** Its latest Ship's state (null before its first). */
    ship: z.string().nullable(),
    /** Its latest turn's number (null before its first): with `turn` and `ship`, what the workbench marks seen. */
    turnSeq: z.number().int().nullable(),
    /** Its latest Ship's number (null before its first): which Ship `ship` is, so a second refusal is news too. */
    shipSeq: z.number().int().nullable() })),
});

// ---- Work rows ----------------------------------------------------------------------------------------------------

/** Untrusted agent-reported text isolated in an attributed quote block (never title or Toolroll copy). */
const agentReportQuoteSchema = z.strictObject({
  attribution: z.string(),
  text: z.string(),
  count: z.number().int().positive().optional(),
});

const workAskSchema = z.enum(["release", "approve", "answer", "flow", "wrong", "review", "setup", "other"]);
/** A Needs-you row as Work says it (browser-workspace.ts BrowserHomeRow). */
const needRowSchema = z.object({
  id: z.string(), title: z.string(), href: z.string(), project: z.string().nullable(), age: z.string(),
  /** When it began waiting (the moment `age` counts from); absent when unknown. What Newest / Oldest first sorts by. */
  at: iso.optional(),
  state: z.enum(["needs", "running", "queued", "done"]),
  ask: workAskSchema.nullable(),
  group: z.enum(["decide", "review", "unblock"]).optional(),
  reason: z.string().nullable(), line: z.string().nullable(),
  action: z.object({ label: z.string(), href: z.string() }).nullable(),
  question: z.object({ id: z.number().int(), text: z.string(), recap: z.string(),
    /** The agent that asked, in words ("Claude"); absent from an older console. */
    agent: z.string().nullable().optional(),
    options: z.array(z.object({ id: z.string(), label: z.string(), consequence: z.string(), recommended: z.boolean() })) }).nullable(),
  /** Untrusted agent-reported text isolated in an attributed quote block; absent on ordinary rows. */
  agentQuote: agentReportQuoteSchema.nullable().optional(),
});
/** A queued task waiting to start again after a failed build (engine-reads.ts waitingOf): when the next try is due
 * (the backoff hold's own end; null: as soon as a builder is free) and the last build's failure in one short line
 * (needs-you.ts failedAttemptSentence; null when the last build didn't fail). Read facts only. */
export const waitingSchema = z.object({ retryAt: iso.nullable(), lastFailure: z.string().nullable(),
  /** Whether the attempt that failed, and the one that comes next, is a build or a plan (the planner's own backoff). */
  attempt: z.enum(["build", "plan"]) });
// (Null whenever a person's hold stands: engine-reads.ts waitingForTasks.)
const linkSchema = z.object({ label: z.string(), href: z.string() });
/** Linked tasks as one item (for-you.ts, which decides the grouping, order, counts and every sentence): draw it as it is. */
export const forYouSchema = z.object({
  /** The tab's number: a group is one item. `needsCount` stays the figure for a client that lists every row. */
  count: z.number().int(),
  /** The two section headings. */
  labels: z.object({ first: z.string(), other: z.string() }),
  /** In order, on the first page only (empty after it). */
  groups: z.array(z.object({
    seen: z.boolean().optional(),
    /** The heading task's agent, as on its own row. */
    provider: z.string().optional(),
    id: z.string(), title: z.string(), href: z.string(), project: z.string().nullable(), at: iso,
    kind: z.enum(["approve", "answer", "failed", "review", "other"]),
    /** "Unblocks 2 approved tasks and 2 more."; null when nothing waits on it. */
    sentence: z.string().nullable(),
    action: linkSchema,
    /** What it waits for itself while no one is needed there: "Offerings and checkout, building". */
    before: z.object({ line: z.string(), href: z.string().nullable(), working: z.boolean() }).nullable(),
    waiting: z.object({
      count: z.number().int(), approved: z.number().int(),
      /** Whether the list starts open. */
      open: z.boolean(),
      /** The row that opens and closes the list, in each state; null for one task, which is simply shown. */
      labels: z.object({ open: z.string(), closed: z.string() }).nullable(),
      /** Show this many rows, then `seeAll` for the rest. */
      first: z.number().int(), seeAll: z.string().nullable(),
      rows: z.array(z.object({ id: z.string(), title: z.string(), href: z.string(), line: z.string() })),
      more: linkSchema.nullable(),
    }).nullable(),
  })),
  /** Rows a group already shows, by id: leave them out of the list under "Other tasks". */
  grouped: z.array(z.string()),
});
/** A Work row's group (work-index.ts WorkIndexGroup): a Needs-you ask, building, or everything else. */
export const WORK_ROW_GROUPS = ["decide", "review", "unblock", "building", "rest"] as const;
/** A Work row's status tone (workspace-ui.ts StatusTone). */
export const WORK_STATUS_TONES = ["attention", "problem", "live", "ready", "done", "muted", "neutral"] as const;
/** A Work row's chip tone (browser-workspace.ts BrowserTaskRow word). */
export const WORK_WORD_TONES = ["", "needs", "ask", "live", "done", "failed"] as const;
/** A task row of the Work list (browser-workspace.ts BrowserTaskRow), the facts a terminal needs. A client lists every
 * row it is sent, whatever its group, tone or token (the token is open: dozens of status words each have their own),
 * by these closed enums and the rank. */
const workRowSchema = z.object({
  seen: z.boolean().optional(),
  fileOverlap: z.string().optional(),
  /** The agent behind the row, by its id ("claude", "codex"): its live or newest run's, else the one chosen for it. A
   * client draws the agent's own logo from it. A phone always gets it, `GET /work/rows` with `x-toolroll-agents: 1`.
   * Absent when no agent is known yet. */
  provider: z.string().optional(),
  id: z.string(), title: z.string(), href: z.string(), project: z.string().nullable(), age: z.string(),
  status: z.object({ label: z.string(), tone: z.enum(WORK_STATUS_TONES), token: z.string() }),
  word: z.object({ word: z.string(), tone: z.enum(WORK_WORD_TONES) }),
  ask: z.string().nullable(),
  chip: z.string().nullable(),
  group: z.enum(WORK_ROW_GROUPS),
  /** 0 waits on a person, 1 runs, 2 queued or waiting (a retry included), 3 finished, 4 stopped or put away. */
  rank: z.number().int(),
  /** Complete work whose project check since it was accepted failed, is out of date (the check command was approved
   * again since it ran: `stale`, never a failure) or can't be read (work-index.ts AfterCheck): the fact its Complete
   * headline doesn't say. Absent on every other row. */
  check: z.enum(["failed", "stale", "unreadable"]).optional(),
  /** Complete work already on its branch (merge-checklist.ts landedRowsOf): its landing words, "Landed on main (abc1234)".
   * Absent on every other row. Display only. */
  landed: z.string().optional(),
  detail: z.string().nullable(),
  problem: z.string().nullable(),
  /** What this waiting row asks; absent when it waits on nobody. */
  need: needRowSchema.nullable(),
  /** A queued task waiting to try again (waitingSchema); null for every other row. */
  waiting: waitingSchema.nullable(),
  /** The tasks this one waits for, by name: the pieces of one sentence, some of them links. Absent when it waits for none. */
  waitsFor: z.array(z.object({ text: z.string(), href: z.string().nullable() })).optional(),
  /** Put-away metadata when this row is archived (`?view=archived`). Absent on active rows. */
  archived: z.object({ by: z.string(), byKind: z.enum(["person", "tidy"]), reason: z.string(), at: iso }).optional(),
  /** Roadmap link metadata when this task was moved to the Roadmap. Absent on active/archived rows. */
  movedToRoadmap: z.object({ itemId: z.string(), by: z.string(), reason: z.string(), at: iso }).optional(),
});

/** `GET /work/rows`: Work's list (`/`) as data, same grouping and Needs-you facts, under the same query keys. */
export const workRowsSchema = z.object({
  alerts: z.array(z.number().int()).optional(),
  alertBadge: z.number().int().optional(),
  version,
  project: z.string().nullable(),
  projectName: z.string(),
  needsCount: z.number().int(),
  /** Pull requests this person can merge now, each a card on their iPhone. Beside `needsCount` and `forYou.count`, which leave them out. */
  readyMerges: z.number().int().positive().optional(),
  /** Linked tasks as one item; absent when none are linked. */
  forYou: forYouSchema.optional(),
  /** The list's own groups in order (null: one plain list). */
  groups: z.array(z.object({ key: z.string(), label: z.string(), count: z.number().int() })).nullable(),
  rows: z.array(workRowSchema),
  /** Waiting asks that are no task row (a held release, a flow card, a setup step), by Work's three groups. */
  needs: z.array(z.object({ key: z.enum(["decide", "review", "unblock"]), label: z.string(), count: z.number().int(), rows: z.array(needRowSchema) })),
  next: z.string().nullable(),
  room: z.literal("workspace"),
  /** The terminal's cost line ("$1.84 today · plan 62%"): today's spend (the UTC day, from the Spend page's own items,
   * unpriced work counted as nothing) and the fullest current subscription window the providers last reported, rounded
   * (null: none reported). The Limits view's audience only (an instance operator); null for everyone else. */
  spend: z.object({ todayUsd: z.number(), estimated: z.boolean().optional(), planPercent: z.number().int().nullable() }).nullable(),
  /** Each provider's subscription windows as last reported (provider_limit): used %, whether the limit is reached and
   * when it resets (null: not reported). The installation's own accounts, so the same audience as `spend`, plus this
   * computer's own local owner (it is their machine's subscriptions); null for everyone else. */
  limits: z.array(z.object({
    provider: z.string(), plan: z.string().nullable(), window: z.string(), usedPercent: z.number(),
    reached: z.boolean(), resetsAt: z.string().nullable(), observedAt: z.string(),
  })).nullable(),
});

// ---- Step cards ---------------------------------------------------------------------------------------------------

const planReading = z.object({
  broadFiles: z.boolean().optional(),
  usualLabel: z.string().optional(),
  risky: z.array(z.string()).optional(),
  differs: z.array(z.string()).optional(),
  plannedAt: z.string().optional(),
  planner: z.string().optional(),
  reviewer: z.string().optional(),
  estimateMinutes: z.number().int().optional(),
  latestRun: z.number().int().optional(),
  brief: planBriefSchema.optional(),
  document: z.string().optional(),
  milestones: z.array(z.string()),
  risks: z.array(z.string()),
  protectedPaths: z.array(z.string()),
  changes: z.array(z.string()),
  checks: z.array(z.object({ id: z.string(), statement: z.string(), evidence: z.array(z.string()) })),
});

export const stepCardSchema = z.object({
  key: z.enum(["plan", "approve", "build", "checks", "review", "ready"]),
  label: z.string(),
  state: z.enum(["done", "current", "stuck", "skipped", "todo"]),
  mark: z.enum(["done", "needs", "live", "wait", "stuck", "skipped", "todo"]),
  sentence: z.string(),
  at: iso.nullable(),
  needsYou: z.boolean(),
  /** Whether this task's chain has this step at all: a "Just code" task (no plan, no separate approval) has no Plan or
   * Approval step, and a client leaves those cards out. */
  inChain: z.boolean(),
  /** The agent behind the step's latest run, when one ran. */
  agent: z.object({ provider: z.string(), model: z.string().nullable(), modelChange: z.string().optional() }).nullable(),
  startedAt: iso.nullable(),
  /** When the step's newest run started (startedAt is its first run's): what "this build has run for" counts from.
   * Left out while the step has no run. */
  latestStartedAt: iso.nullable().optional(),
  finishedAt: iso.nullable(),
  /** The step's runs' recorded cost together; null when none is recorded. */
  costUsd: z.number().nullable(),
  runs: z.array(z.number().int()),
  /** The Approval step's terms while an approval waits (approval-summary.ts, the same summary every surface shows):
   * decisions and differences as rows, risks never folded, the usual project settings by name, and `key`, which a yes
   * pins (`task approve --terms <key>`) so a change to what was shown refuses. Absent on every other card. */
  terms: z.object({
    reading: planReading.optional(),
    key: z.string(),
    revision: z.string().nullable(),
    rows: z.array(z.object({ label: z.string(), words: z.string(), lines: z.array(z.string()) })),
    warnings: z.array(z.string()),
    decision: z.object({
      question: z.string(),
      from: z.string().nullable(),
      summary: z.array(z.string().max(80)).max(3),
      planSteps: z.number().int().nonnegative().nullable(),
      planFiles: z.number().int().nonnegative().nullable(),
      agents: z.object({ plan: z.string().nullable(), build: z.string().nullable(), review: z.string().nullable() }),
      estimateMinutes: z.number().int().nonnegative().nullable(),
      risk: z.object({ reach: z.enum(["low", "medium", "high"]), undo: z.enum(["low", "medium", "high"]),
        proof: z.enum(["low", "medium", "high"]), secrets: z.enum(["low", "medium", "high"]) }),
      unusual: z.array(z.string()),
      recommended: z.enum(["approve", "replan"]),
      waiting: z.object({ index: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
    }).optional(),
    usualLabel: z.string(),
    usual: z.array(z.object({ label: z.string(), words: z.string() })),
  }).optional(),
});

/** `GET /t/<task>/steps`: the task page's stepper rows (workspace-ui.ts stepRowsOf over the same road) with who ran
 * each step, when, and what it cost; `cards` is null when the task has no road (cancelled, or no status yet). */
/** One of the Lead's cards to an agent (lead-sent.ts LeadSent). */
export const leadSentSchema = z.object({
  act: z.enum(["told", "asked", "stopped", "new"]), name: z.string(), provider: z.string(), task: z.string(), text: z.string(), status: z.string(),
  alert: z.literal(true).optional(), by: z.string(), readAt: z.string().optional(), why: z.string().optional(), again: z.literal(true).optional(),
  answer: z.object({ asked: z.string(), from: z.string(), was: z.string().optional(), change: z.literal(true).optional(), sendBack: z.string().optional() }).optional(),
});
export const stepCardsSchema = z.object({
  /** The agent's questions the Lead answered from what the person had settled, newest first. `card` names one to change it. */
  leadAnswers: z.array(z.object({ card: z.number().int(), sent: leadSentSchema })).optional(),
  recovery: z.object({
    kind: z.enum(["archive", "scope", "plan", "finding", "initial", "retry", "unlink", "recheck", "resume", "reply", "unhold", "place", "route"]),
    choices: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
    target: z.string().optional(), task: z.string(), summary: z.string(),
    stamp: z.string().optional(), version: z.string().optional(), source: z.string().optional(),
    goal: z.string().optional(), exclusions: z.string().optional(), paths: z.string().optional(),
    requirements: z.array(z.string()).optional(), budget: z.string().optional(),
    finding: z.number().int().optional(), round: z.number().int().optional(),
    run: z.number().int().optional(), head: z.string().optional(), digest: z.string().optional(),
  }).optional(),
  question: z.object({
    id: z.number().int(), text: z.string(), recap: z.string(), agent: z.string().nullable(),
    options: z.array(z.object({ id: z.string(), label: z.string(), consequence: z.string(),
      recommended: z.boolean(), reversible: z.boolean() })),
  }).optional(),
  opening: z.string().optional(),
  fileOverlap: z.string().optional(),
  /** What a person chose for the workflow this task belongs to (as a message's `setup`), who, and whether that is the reader. */
  setup: taskSetup.extend({ by: z.string(), you: z.boolean() }).optional(),
  version,
  task: z.object({ id: z.string(), root: z.string(), title: z.string(), state: z.string(), project: z.string().nullable() }),
  chain: z.enum(["plan-first", "just-code"]),
  headline: z.string().nullable(),
  liveRun: z.number().int().nullable(),
  liveProgress: z.object({ title: z.string(), detail: z.string(), startedAt: iso.nullable(), changes: z.boolean() }).optional(),
  steer: z.object({
    canSteer: z.boolean(), reason: z.string().nullable(), pause: z.boolean().optional(),
    stopRun: z.number().int().nullable().optional(), stopLabel: z.string().nullable().optional(),
  }).optional(),
  /** The task's newest run, live or finished (null: none yet): the `run` a cancel names as the build it showed. */
  latestRun: z.number().int().nullable(),
  /** Every build of the task's versions (its revisions included), newest first: "attempt N" is the Nth of them, the count
   * the task page's results use. */
  familyBuilds: z.array(z.number().int()).optional(),
  /** The agent each step of this task runs: its approved route, else the proposed or recommended one. `chosen` says
   * whether a person overrode the recommendation for this task. Null when the task has no exact route to show. */
  models: z.array(z.object({ phase: z.string(), provider: z.string(), model: z.string(), chosen: z.enum(["recommended", "override", "pinned"]) })).nullable(),
  cards: z.array(stepCardSchema).nullable(),
  /** The result waiting for this person's Accept or Send back, as the task page's own forms carry it: `run` and the
   * `receipt` digest it was read at (POST /t/<task>/complete), and the `source` its revision is bound to
   * (POST /r/<run>/comment intent=revise). Null when no result waits to be checked. Read facts only, never permission:
   * every act re-proves them. */
  review: z.object({ buildNow: z.boolean().optional(), run: z.number().int(), receipt: z.string().regex(/^[0-9a-f]{64}$/), source: z.string(),
    /** What accepting this result means for the person reading it, said before they press Accept (T2's owed facts), in
     * the words the completion itself would use. `owed`: an acceptance Accept records besides completing (the person's
     * own check, or an exception that needs a reason); `blockers`: why completing is refused now (a failed required
     * check, an open requirement); `needs`: who else has to complete it, or why this person can't (protected work on a
     * one-person approval, a fast start that grew). Display only: the completion decides again. */
    accept: z.object({ owed: z.enum(["person-check", "exception"]).nullable(), blockers: z.array(z.string()), needs: z.string().nullable() }),
  }).nullable(),
  /** Open build shell's build: the result waiting for review, else the newest build (`run`), and why a terminal can't
   * be opened on it (no saved result, no saved commit), in the words the start would refuse with; null `why` when it
   * can be. A client refuses before asking anyone to confirm. Display only: the start proves it again. Null when the
   * task has no build. */
  shell: z.object({ run: z.number().int(), why: z.string().nullable() }).nullable(),
  /** Why a failed task stopped, as the task page and `task show` say it: the latest finished attempt's reason in one
   * plain line (needs-you.ts failedAttemptSentence), the build attempts that failed in a row, and one suggestion. Null
   * unless the task failed. */
  failure: z.object({ line: z.string(), failedInARow: z.number().int(), suggestion: z.string().nullable(),
    /** The last lines the agent wrote before it stopped, cleaned (store.ts agentSaidOf over agent-said.ts agentSaidTail:
     * at most AGENT_SAID_LINES lines of plain text, each at most AGENT_SAID_CHARS characters, no folder or key); null
     * when none was kept. */
    agentSaid: z.array(z.string()).max(8).nullable() }).nullable(),
  /** A queued task waiting to start again (waitingSchema), with what the agent said on its way out of the last build
   * (as failure.agentSaid); null otherwise, and null whenever a person's hold stands. */
  waiting: waitingSchema.extend({ agentSaid: z.array(z.string()).max(8).nullable() }).nullable(),
  /** A person's hold on the task (the operator's own: Stop retrying, "Hold the next attempt"): its id, which Resume
   * names (POST /t/<task>/unhold `hold`, proved where it is released), its reason, and the last build's failure in a
   * short line. Null when none stands. */
  held: z.object({ id: z.number().int(), reason: z.string(), lastFailure: z.string().nullable() }).nullable(),
  /** What Retry binds to (local-owner-acts.ts retryPinsOf): the latest build and the approved scope's digest, posted
   * to POST /t/<task>/requeue as `run` and `digest`, the same act the task page's Retry is (re-proved there). Null
   * unless the approved task failed or its result needs rebuilding. */
  retry: z.object({ run: z.number().int(), digest: z.string() }).nullable(),
  /** A plan that stopped on this version (engine-reads.ts planStoppedOf): its open planning incident (`kind` plan: the
   * plan failed its checks; question: the planner's question did; stalled: planning failed again and again), what
   * stopped it in one plain line, why the plan was refused and what the agent said (each cleaned, at most eight lines;
   * null when none was kept), and what Plan again posts to POST /t/<task>/plan as `incident` and `source` (null when it
   * can't be asked as it stands). Read facts only: Plan again proves them again. Null when no plan stopped. */
  planStopped: z.object({ incident: z.number().int(), kind: z.enum(["plan", "question", "stalled"]), line: z.string(),
    problems: z.array(z.string()).max(8).nullable(), agentSaid: z.array(z.string()).max(8).nullable(),
    again: z.object({ source: z.string().regex(/^[0-9a-f]{64}$/) }).nullable() }).nullable(),
  /** What asking for a plan posts to POST /t/<task>/plan as `source` (the planning source read: local-owner-acts.ts
   * planSourceOf), under the task page's own "plan first" rule. Null when a plan can't be asked for. */
  plan: z.object({ source: z.string().regex(/^[0-9a-f]{64}$/) }).nullable(),
  /** A plan asked for that waits to start (engine-reads.ts planQueuedOf): queued, the plan requested, no approved scope,
   * nothing running and no hold. Its planner starts on its own, so Stop retrying (a hold) applies to it; a task filed with
   * no plan asked for and no approval reads false. Read facts only. */
  planQueued: z.boolean(),
  /** The tasks it waits for, by name (`workRows.rows[].waitsFor`): the pieces of one sentence, some of them links. Absent
   * when it waits for none, and from an older console. */
  waitsFor: z.array(z.object({ text: z.string(), href: z.string().nullable() })).optional(),
  /** Who approved this task's scope: a person (`you` when it is the reader), or a rule (`automatic`). Null while no
   * approval stands. A "Just code" task's yes came with the task, so a client says who gave it. */
  approval: z.object({ by: z.string(), you: z.boolean(), automatic: z.boolean() }).nullable(),
  /** The task's current scope digest: what a model pick posts back to POST /t/<task>/route as `sawDigest` (a pick made
   * against another digest is refused). Null while the task has no plan to pick against. */
  scopeDigest: z.string().nullable(),
  /** The agents a model pick may name for this task, by role (agentconfig.ts agentChoicesFor, selectable only: exactly the
   * choices the route proves again), posted as `agent` = `provider|model`. Review is never per task. Null while the task
   * has no plan to pick against. */
  agentChoices: z.object({ plan: z.array(z.object({ provider: z.string(), model: z.string() })), build: z.array(z.object({ provider: z.string(), model: z.string() })) }).nullable(),
  /** A model pick kept while a run held the task (local-owner-acts.ts): it applies when that run ends (`next-run`) or once
   * it has stopped (`restart`), as the person who picked it (`by`, at `at`). `problem`: why it couldn't be applied then,
   * in words; it waits for a new pick. Null when none waits. */
  pendingAgentChange: z.object({ phase: z.enum(["plan", "build"]), provider: z.string(), model: z.string(), when: z.enum(["next-run", "restart"]), by: z.string(), at: z.string(),
    problem: z.string().nullable() }).nullable(),
  /** Its landing history when its work is already on its branch (local-landing.ts landingHistoryOf, merge-checklist.ts
   * landedNowOf): the words the task page leads with ("Landed on main (abc1234)", "· a later commit reverted it" when
   * proved). Display only: it never makes anything landable. Null when it hasn't landed (or the project publishes
   * through pull requests). */
  landing: z.object({ words: z.string(), reverted: z.boolean() }).nullable(),
  /** The approved check (task-status.ts approvedCheckStateOf), present only when it holds the result back: `failed`,
   * `stale` (the check command was approved again since it ran: out of date, never a failure) or `unreadable`. A client
   * marks only `failed` as a failure. */
  check: z.enum(["failed", "stale", "unreadable"]).optional(),
  /** What Run checks again posts to POST /r/<run>/checks as `level` (the task page's own Run checks): the current
   * result's build and the level its project has a command for, when its check failed, is out of date, can't be read or
   * didn't run. Display only: the console decides who may at the post, as for the page. Absent otherwise. */
  runChecks: z.object({ run: z.number().int(), level: z.enum(["quick", "full"]) }).optional(),
  /** An accepted result behind its project's main, not landed, in a project without pull requests (merge-checklist.ts
   * behindMainOf): Send back is the way on, since its next attempt starts with main merged in (revision-catch-up.ts).
   * What that send back posts to POST /r/<run>/comment intent=revise (`run`, `source`), the `receipt` it was read at, the
   * branch and how far behind, and the feedback the task page prefills (`note`). Absent otherwise, and when the last such
   * merge conflicted with main as it is now. Read facts only: the post proves them again. */
  behindMain: z.object({ run: z.number().int(), receipt: z.string().regex(/^[0-9a-f]{64}$/), source: z.string(), main: z.string(), behind: z.number().int(), note: z.string() }).optional(),
  /** The findings sent to this task's family (findings.ts, the task page's Findings section), newest first, at most
   * FINDINGS_MAX: who sent each (`source`, and `from` in words), its severity, the file and line it names, its summary
   * (cleaned: no controls or secrets) and where it stands. Display only. Optional: an older console doesn't send it. */
  findings: z.array(z.object({ id: z.number().int(), source: z.enum(["build-review", "person", "lead", "check-failure"]), from: z.string(),
    severity: z.enum(["HIGH", "MEDIUM", "LOW"]).nullable(), file: z.string().nullable(), line: z.number().int().nullable(), summary: z.string(),
    state: z.enum(["open", "accepted", "rejected", "with-person", "closed"]) })).max(FINDINGS_MAX).optional(),
  /** The stopped attempt that can be resumed (task-control.ts taskControlOf `paused`, the fact the task page's Resume
   * button names): display only; Gate 2 `task.resume` proves it again. */
  stopped: z.object({ run: z.number().int() }).nullable().optional(),
  /** Present when this task was moved to the Roadmap (read-only on Mac/iOS). Absent otherwise. */
  movedToRoadmap: z.object({ itemId: z.string(), itemTitle: z.string().nullable(), by: z.string(), reason: z.string(), at: iso }).nullable().optional(),
  room: z.string(),
  finish: z.object({
    step: z.string(), canAct: z.boolean(), accepted: z.boolean().optional(), run: z.number().int().optional(),
    receipt: z.string().optional(), target: z.string().optional(), pr: z.number().int().nullable().optional(),
    url: z.string().nullable().optional(), state: z.string().optional(), label: z.string().optional(), detail: z.string().optional(),
    method: z.string().optional(), base: z.string().nullable().optional(), canMerge: z.boolean().optional(),
    anyway: z.string().nullable().optional(), mergeCommit: z.string().nullable().optional(), branch: z.string().nullable().optional(),
    landed: z.string().nullable().optional(), canLand: z.boolean().optional(), canUndo: z.boolean().optional(),
    kept: z.object({ commit: z.string(), branch: z.string(), command: z.string().nullable() }).nullable().optional(),
  }).nullable().optional(),
});

/** `GET /t/<task>/approval`: the approval waiting for this person's yes on a task (a sent-back revision's plan, say), read
 * once when the person asks to approve it. It is the task page's own approval form as data (task-views.ts taskViewData,
 * the same assembly): `terms`, every term the yes agrees to (approval-summary.ts summaryLines, the summary whose key the
 * digest binds, read into rows as Build's offer is, then what the plan changed and the notes sent back); `digest`, what
 * the page's form posts; and `nonce`, minted for this person, this task and this digest (single use, short-lived), as
 * the page mints one when it renders, and the same one again while it is held. Only a terminal client's session
 * presenting its own key may read it (it mints); browser sessions use the task page. The yes is POST /t/<task>/approve with `digest`, `nonce` and an empty `token`:
 * the browser's own route, which proves everything again. `problem` (with no digest and no nonce) when nothing here can
 * take this person's yes: nothing waits, or this approval needs their password (the browser asks for it). */
export const approvalCardSchema = z.object({
  reading: planReading.optional(),
  version,
  task: z.string(),
  /** The summary's key (the step card's `terms.key`): the terms this card shows, which the digest binds. A client
   * compares it with the steps it reads later to know the terms it showed still stand. */
  key: z.string().nullable(),
  digest: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/).nullable(),
  terms: z.array(z.object({ label: z.string(), words: z.string() })),
  problem: z.string().nullable(),
});

// ---- Task conversation --------------------------------------------------------------------------------------------

/** Whose words these are. `person`: typed by `by` themselves, as Toolroll recorded it when they did. `sent`: filed under
 * `by`'s sign-in, with no record of who typed it (a command, a card, a note from before that was kept). A client says
 * "you" only for `person` words that are `mine`. */
export const CONVERSATION_WORDS = ["person", "sent", "lead", "agent", "outside"] as const;
const conversationWords = z.enum(CONVERSATION_WORDS);
const conversationItem = { key: z.string(), at: iso };
/** One thing in a task's conversation (task-conversation.ts). `key` never changes for the same thing. `cut`: its text was
 * shortened to fit. */
const conversationItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("request"), ...conversationItem, text: z.string(), cut: z.literal(true).optional(), by: z.string().nullable(), mine: z.boolean(), from: conversationWords }),
  /** A note to the agent. `context`: what was filled in around the person's words. `replyTo`: the question it answers. */
  z.object({ kind: z.literal("message"), ...conversationItem, text: z.string(), cut: z.literal(true).optional(), by: z.string(), mine: z.boolean(), from: conversationWords,
    context: z.string().optional(), replyTo: z.string().optional(),
    receipt: z.enum(["sent", "received", "used", "stopped", "failed", "ended"]) }),
  /** The agent's words. `handedIn`: what it handed in, rather than what it said on the way. */
  z.object({ kind: z.literal("agent"), ...conversationItem, run: z.number().int(), text: z.string(), cut: z.literal(true).optional(), handedIn: z.literal(true).optional() }),
  z.object({ kind: z.literal("step"), ...conversationItem, run: z.number().int(), tool: z.string(), target: z.string().optional(), webSearch: z.literal(true).optional(), why: z.string().optional(),
    endedAt: iso.nullable(), ok: z.boolean().nullable(),
    /** While it hasn't ended: the id its live `done` record carries. */
    live: z.string().optional() }),
  /** `ask`: `decision` answers through decision.answer, `reply` through a reply to the agent. */
  z.object({ kind: z.literal("question"), ...conversationItem, run: z.number().int(), ask: z.enum(["decision", "reply"]), id: z.number().int(), text: z.string(), cut: z.literal(true).optional(),
    state: z.enum(["open", "answered", "closed"]) }),
  /** The choice someone made. `note`: words sent with it, and `from` says whose those are. */
  z.object({ kind: z.literal("answer"), ...conversationItem, id: z.number().int(), text: z.string(), note: z.string().optional(), cut: z.literal(true).optional(), by: z.string(), mine: z.boolean(), from: conversationWords }),
  z.object({ kind: z.literal("plan"), ...conversationItem, task: z.string(), version: z.number().int(), change: z.enum(["initial", "operator-edit", "builder-proposal"]),
    status: z.enum(["applied", "blocked", "rejected"]), text: z.string(), cut: z.literal(true).optional() }),
  z.object({ kind: z.literal("files"), ...conversationItem, run: z.number().int(), count: z.number().int(), additions: z.number().int(), deletions: z.number().int(),
    files: z.array(z.object({ path: z.string(), additions: z.number().int().nullable(), deletions: z.number().int().nullable() })).max(12) }),
  /** A result sent back: the notes that made the revision `task`. `more`: notes not shown here. */
  z.object({ kind: z.literal("revision"), ...conversationItem, task: z.string(),
    notes: z.array(z.object({ text: z.string(), cut: z.literal(true).optional(), path: z.string().nullable(), line: z.number().int().nullable(), by: z.string(), mine: z.boolean(), from: conversationWords, context: z.string().optional() })).max(20),
    more: z.number().int() }),
  z.object({ kind: z.literal("started"), ...conversationItem, run: z.number().int(), role: z.string(), provider: z.string(), agent: z.string(), model: z.string().nullable() }),
  z.object({ kind: z.literal("ended"), ...conversationItem, run: z.number().int(), role: z.string(), outcome: z.enum(["built", "failed", "refused", "parked", "no-change", "interrupted"]), text: z.string().nullable() }),
  /** Why a run's steps aren't here: past their keeping time, on another computer, stopped at the size limit, or unreadable. */
  z.object({ kind: z.literal("gone"), ...conversationItem, run: z.number().int(), reason: z.enum(["expired", "elsewhere", "limit", "unreadable"]), computer: z.string().optional() }),
]);
/** `GET /t/<task>/conversation[?before=<older>]`: a task and every revision of it, oldest first within the page. `older`
 * reads the page before this one (null: this is the beginning). `live`: the run working now, and where its live window
 * continues after this page (null: nothing to read yet). */
export const taskConversationSchema = z.object({
  version,
  task: z.string(), root: z.string(),
  items: z.array(conversationItemSchema).max(40),
  older: z.string().nullable(),
  /** The newest run's agent: whom a message is for. */
  agent: z.object({ provider: z.string(), name: z.string(), model: z.string().nullable() }).nullable(),
  live: z.object({ run: z.number().int(), cursor: z.string().nullable() }).nullable(),
});

// ---- Result diff --------------------------------------------------------------------------------------------------

const diffProblemSchema = z.string().nullable();
const diffEntrySchema = z.object({ file: z.number().int(), path: z.string(), oldPath: z.string().nullable(), additions: z.number().int(), deletions: z.number().int(), binary: z.boolean(),
  hunks: z.number().int() });
const evidenceChecksSchema = z.strictObject({
  status: z.enum(["passed", "failed", "not-run", "unavailable"]),
  level: z.enum(["quick", "full", "off"]).nullable(),
  exitCode: z.int().nullable(),
  logArtifactId: z.int().positive().nullable(),
  skipped: z.boolean(),
  stale: z.boolean(),
  shortened: z.boolean(),
  rows: z.array(z.strictObject({
    label: z.string().max(160), result: z.string().max(160), artifact: z.int().positive().nullable(),
  })).max(4),
  omittedRows: count,
});
const resultEvidenceSchema = z.strictObject({
  task: z.string(),
  run: z.int().positive(),
  commit: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  receipt: z.string().regex(/^[a-f0-9]{64}$/),
  checks: evidenceChecksSchema,
  screenshots: z.array(z.strictObject({
    artifact: z.int().positive(), caption: z.string().max(160), side: z.enum(["before", "after", "main"]),
  })).max(2),
  omittedScreenshots: count,
  unavailableScreens: count,
  files: z.array(diffEntrySchema).max(10),
  hunks: z.array(z.strictObject({
    file: count, header: z.string().max(160), lines: z.array(z.string().max(160)).max(40),
  })).max(3),
  omittedFiles: count,
  omittedHunks: count,
  omittedLines: count,
  shortenedLines: count,
  patchTruncated: z.boolean(),
  problem: diffProblemSchema,
}).refine(summary => summary.hunks.reduce((total, hunk) => total + hunk.lines.length, 0) <= 40);
export type ResultEvidenceSummary = z.infer<typeof resultEvidenceSchema>;

/** `GET /t/<task>/diff[?run=]`: the result's changed files with their counts, from its sealed patch (never the result
 * document). `file` is each file's index for the hunks read. */
export const resultDiffSchema = z.object({
  version,
  task: z.string(),
  run: z.number().int().nullable(),
  totals: z.object({ files: z.number().int(), additions: z.number().int(), deletions: z.number().int(), binary: z.number().int(), filesTruncated: z.boolean() }).nullable(),
  files: z.array(diffEntrySchema),
  patchTruncated: z.boolean(),
  /** Why there is no file list (no result yet, a capture that failed, bytes that didn't verify); null when there is one. */
  problem: diffProblemSchema,
});

const diffLineSchema = z.object({ kind: z.enum(["context", "addition", "deletion", "meta"]), text: z.string(), oldLine: z.number().int().nullable(), newLine: z.number().int().nullable() });
/** `GET /t/<task>/diff?run=<id>&file=<n>`: one file's hunks, from the same sealed patch. */
export const resultDiffFileSchema = z.object({
  version,
  task: z.string(),
  run: z.number().int(),
  file: z.object({ file: z.number().int(), path: z.string(), oldPath: z.string().nullable(), meta: z.array(z.string()),
    hunks: z.array(z.object({ header: z.string(), lines: z.array(diffLineSchema) })),
    /** The file's length at the result, when the patch itself says it (an added file's one hunk is the whole file; a
     * deleted file has none): a client draws no "more lines below" past its end. Null when only a context read knows. */
    lineCount: z.number().int().nonnegative().nullable() }),
  linesTruncated: z.boolean(),
});

/** Lines one expand asks for at most (`count`): a terminal never reads a whole file through this road. */
export const DIFF_CONTEXT_MAX = 100;
/** `GET /t/<task>/diff?run=<id>&file=<n>&from=<line>&count=<n>`: lines `from`..`from+count-1` of that file as the result
 * left it (its head commit, read by Toolroll from its own record of the project and the run, never from the checkout),
 * to show context a hunk hides. `lineCount` is the file's length there; `lines` stop at its end. `problem` says why there
 * are none (the file was removed, isn't text, or the result's commit can't be read); lines that look like a key are
 * replaced with a marker, as the saved diff does. */
export const resultDiffContextSchema = z.object({
  version,
  task: z.string(),
  run: z.number().int(),
  file: z.number().int(),
  from: z.number().int(),
  lines: z.array(z.object({ newLine: z.number().int(), text: z.string() })),
  lineCount: z.number().int().nullable(),
  problem: z.string().nullable(),
});

// ---- Agents on this computer ---------------------------------------------------------------------------------------

/** What an agent can be used for now (agent-detect.ts agentUsesOf), worked out per agent on the server: `supported`,
 * Toolroll can use it for this at all (a picker lists it; false reads "not yet"); `ready`, it can now; `mark`, the short
 * words a picker shows beside one that isn't ready ("not installed", "sign in", "check it first", "not yet"), or beside a
 * ready one that would run better another way (Gemini before its check: "check it first"); `reason`, one plain sentence
 * why; `fix`, the command that fixes it, when there is one. A client shows these as given, so a new agent or reason
 * needs no client change. */
const agentUseSchema = z.object({
  supported: z.boolean(),
  ready: z.boolean(),
  mark: z.string().nullable(),
  reason: z.string().nullable(),
  fix: z.string().nullable(),
});

/** `GET /engine/agents`: every supported coding agent on the console's computer as its last detection saw it
 * (agent-detect.ts; the console looks in the background, a read never does), who the first task goes to, and the first
 * run's lines every screen shows. `checkedAt` null: not looked for yet since the console started (the lines say so).
 * Facts only, never a credential: a sign-in is "signed in" and how, in fixed words. */
export const agentsReadSchema = z.object({
  version,
  checkedAt: iso.nullable(),
  agents: z.array(z.object({
    id: z.string(),
    name: z.string(),
    state: z.enum(["signed-in", "signed-out", "unknown", "not-installed"]),
    how: z.string().nullable(),
    /** The command that signs it in, for an installed agent that isn't; null otherwise. */
    signIn: z.string().nullable(),
    /** It can take a task now. */
    ready: z.boolean(),
    /** What it still needs before it takes tasks; null when nothing. */
    next: z.string().nullable(),
    /** How to add it (agent-detect.ts AGENT_SETUP, Toolroll's own constants): the exact commands, whether the console
     * runs its install or sign-in in a pane for the person (POST /term/agent/install, /term/agent/sign-in), what key it
     * needs and where, an ACP agent's one-time check, and a note. Empty in the summary view. */
    setup: z.object({
      install: z.string().nullable(),
      canInstall: z.boolean(),
      signIn: z.string().nullable(),
      canSignIn: z.boolean(),
      key: z.string().nullable(),
      check: z.string().nullable(),
      note: z.string().nullable(),
      /** For an npm install: the registry the person's own ~/.npmrc sends this package to when it isn't the public one
       * (agent-detect.ts npmRegistryOf; scheme, host and path only), and whether that file may set another one this
       * can't follow. */
      registry: z.string().nullable(),
      registryUnsure: z.boolean(),
    }),
    /** Direct Chat with it (absent from a console older than this field). */
    chat: agentUseSchema.optional(),
    /** Building tasks with it, and the task roles it may fill ("plan", "build", "repair", "review"); whether builds are
     * routed to it is `ready`'s (absent from a console older than this field). */
    build: agentUseSchema.extend({ roles: z.array(z.string()) }).optional(),
  })),
  firstTask: z.object({ id: z.string(), name: z.string() }).nullable(),
  lines: z.array(z.string()),
});

/** `GET /engine/models`: the installation's model choices as Settings → Models shows them (server/settings.ts): the
 * planner, the builder, the builders for small and for large or risky tasks (`build-light`, `build-strong`: "" until
 * one is added) and the reviewer, each with what it is now and what it may be set to, the state digest a change
 * posts back (POST /settings/models/agent), and each default agent's preset (every role, as one change). `canChange`:
 * this session may change them (an instance operator; a local owner on a solo install). */
export const modelsReadSchema = z.object({
  version,
  canChange: z.boolean(),
  reviewSuggestion: z.object({ provider: z.string(), model: z.string(), words: z.string(), action: z.string() }).optional(),
  digest: z.string(),
  problem: z.string().nullable(),
  roles: z.array(z.object({
    key: z.enum(["plan", "build", "build-light", "build-strong", "review"]),
    label: z.string(),
    /** "provider|model" as the form posts it; "" when not set. */
    current: z.string(),
    words: z.string(),
    choices: z.array(z.object({ provider: z.string(), label: z.string(), models: z.array(z.object({ value: z.string(), label: z.string(),
      /** The model without its price, when the client asked (`names=1`). */
      name: z.string().optional() })) })),
  })),
  defaultAgent: z.string().nullable(),
  presets: z.array(z.object({ agent: z.string(), name: z.string(), words: z.string(),
    /** Every role the editor owns, as the form posts it ("provider|model", or "clear"). */
    fields: z.record(z.string(), z.string()) })),
});

// ---- Live terminals (take over) -------------------------------------------------------------------------------------

/** `GET /term/state`: this session's live terminals (server/terminals.ts; a local owner's session only on a solo install).
 * `task` and `run`: the build a take-over opened on (Toolroll's record), null for a terminal started on a project. */
export const termStateSchema = z.object({
  available: z.boolean(),
  problem: z.string().nullable(),
  programs: z.array(z.enum(["claude", "codex", "antigravity", "shell"])),
  projects: z.array(z.object({ path: z.string(), name: z.string() })),
  sessions: z.array(z.object({
    id: z.string().regex(/^[0-9a-f]{32}$/), repo: z.string(), project: z.string(), program: z.enum(["claude", "codex", "antigravity", "shell"]), branch: z.string(),
    startedAt: iso, endedAt: iso.nullable(), exit: z.object({ code: z.number().int().nullable(), signal: z.number().int().nullable() }).nullable(),
    cleanup: z.enum(["clean", "uncertain"]).nullable(), task: z.string().nullable(), run: z.number().int().nullable(),
    /** The Direct Chat this terminal shares its session with. */
    threadId: z.string().regex(/^[0-9a-f]{32}$/).nullable().optional(),
  })),
  /** With `?thread=`: what that chat offers and who drives it. */
  sessionView: sessionViewSchema.optional(),
});
/** `POST /term/start`: the terminal started (attach at `/term/<id>/socket`), or why not, in words. */
export const termStartedSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), id: z.string().regex(/^[0-9a-f]{32}$/), threadId: z.string().regex(/^[0-9a-f]{32}$/).optional(), sessionView: sessionViewSchema.nullable().optional() }),
  z.object({ ok: z.literal(false), error: z.string(), waiting: z.boolean().optional() }),
]);

// ---- Central Lead chat ----------------------------------------------------------------------------------------------

/** An internal Toolroll link inside a Lead card or proposal; `task` and `tab` are parsed on the server from fixed paths,
 * never inferred from model prose, so a terminal client can jump its Peek inspector directly to that task and tab. */
const leadLinkSchema = z.object({
  label: z.string(),
  href: z.string(),
  task: z.string().nullable(),
  tab: z.enum(["live", "steps", "diff"]).nullable(),
});

const leadCardPrimarySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("confirm"), label: z.string(), irreversible: z.boolean(), native: z.boolean() }),
  z.object({ kind: z.literal("link"), label: z.string(), href: z.string(), task: z.string().nullable(), tab: z.enum(["live", "steps", "diff"]).nullable() }),
]);

/** One card attached to a Lead reply: either a Toolroll data card (`data: true`, with `card` carrying the validated
 * `ChatCard` blocks) or an actionable proposal (`data: false`, plain-text `lines`, confirmable via POST /chat/proposal/<id>/confirm). */
export const leadChatCardSchema = z.object({
  /** The Lead's own crew change, shown as one quiet line. `on`: how the chat still stands, so the person can switch it
   * back. `task`: the agent it redirected or stopped; `stopped` while that stop still holds. */
  crew: z.object({ board: z.number().int(), on: z.boolean().optional(), task: z.string().optional(), stopped: z.literal(true).optional() }).optional(),
  /** What the Lead told, asked or stopped: the agent, its words and where they stand (lead-sent.ts). It replaces the card. */
  sent: leadSentSchema.optional(),
  setup: setupSnapshot.optional(),
  workflow: z.boolean().optional(),
  workflowDraft: z.object({
    requested: resolvedSetup.optional(), setupFrom: z.string().optional(), signals: setupSignals.optional(), alternatives: alternativeCosts.optional(),
    change: chatUpdate.extend({ button: z.string(), from: z.string(), to: z.string(), estimateMicrousd: z.number().nullable() }).optional(),
    kind: z.enum(["draft", "replan", "setup"]), replaces: z.number().optional(), preset: z.string(),
    planning: z.enum(["dynamic", "preset"]), communication: z.enum(["isolated", "crew"]),
    planningBy: z.enum(["person", "lead", "workflow", "project"]), communicationBy: z.enum(["person", "lead", "workflow", "project"]), reason: z.string(),
    costRange: z.object({ minMicrousd: z.number(), maxMicrousd: z.number() }),
    steps: z.array(z.object({ id: z.string(), title: z.string(), kind: z.string(), uncappedAgents: z.array(z.string()).optional(),
      /** In a new plan for a paused job, against the plan it replaces; `removed` names the steps left out. */
      change: z.string().optional() })),
    removed: z.array(z.string()).optional(),
    /** Where the draft's words came from, a line each, as its terms say it. A card never folds these away. */
    outside: z.array(z.string()).optional(),
  }).optional(),
  taskHeadline: z.string().optional(),
  taskCurrent: z.string().optional(),
  taskNeed: z.object({
    sentence: z.string().max(300), action: z.string().max(60), destination: z.string().max(40).optional(),
    run: z.number().int().positive().optional(), decision: z.number().int().positive().optional(), finding: z.number().int().positive().optional(),
  }).optional(),
  id: z.number().int(),
  kind: z.string(),
  label: z.string(),
  state: z.enum(["pending", "confirmed", "refused", "dismissed", "expired"]),
  data: z.boolean(),
  lines: z.array(z.string()),
  card: chatCardSchema.nullable(),
  said: z.string().nullable(),
  note: z.string().nullable(),
  primary: leadCardPrimarySchema.nullable(),
  dismissable: z.boolean(),
  links: z.array(leadLinkSchema),
});

const leadAskSchema = z.object({
  turn: z.number().int(),
  question: z.string(),
  options: z.array(z.string()),
  open: z.boolean(),
  stale: z.boolean(),
});

/** What the lead said and did before an answer (lead-work.ts), for a surface that draws it: additive, absent on older messages. */
const leadWorkSchema = z.object({
  v: z.literal(1),
  ms: z.int(),
  parts: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("say"), id: z.string(), text: z.string(), answer: z.literal(true).optional() }),
    z.object({ kind: z.literal("message"), id: z.string(), message: z.number().int(), text: z.string() }),
    z.object({ kind: z.literal("work"), id: z.string(), summary: z.string(), calls: z.array(z.object({
      id: z.string(), label: z.string(), found: z.string().optional(), state: z.enum(["running", "succeeded", "failed"]), reason: z.string().optional() })) }),
  ])),
  fold: z.string().optional(),
});

const pageRefSchema = z.strictObject({ id: z.int().positive(), latest: z.boolean(), options: z.boolean(), revision: z.int() });
export type LeadPageRef = z.infer<typeof pageRefSchema>;

const leadMessageSchema = z.object({
  pageRefs: z.array(pageRefSchema).optional(),
  updateTitle: z.string().optional(),
  earlierUpdate: z.boolean().optional(),
  automatic: z.boolean().optional(),
  /** What the person chose when they sent it; `auto` is a part they left to the Lead. Absent when they chose nothing. */
  setup: taskSetup.optional(),
  /** The crew this message also went to. */
  crew: z.object({ board: z.int(), job: z.string() }).optional(),
  id: z.number().int(),
  role: z.enum(["operator", "assistant"]),
  text: z.string(),
  activity: z.string().nullable(),
  work: leadWorkSchema.optional(),
  createdAt: iso,
  cards: z.array(leadChatCardSchema),
  ask: leadAskSchema.nullable(),
});

const leadQueuedSchema = z.object({
  id: z.number().int(),
  text: z.string(),
  status: z.enum(["queued", "starting", "cancelled", "failed", "uncertain", "no_answer", "stopped"]),
  detail: z.string().nullable(),
});

/** `GET /engine/chat[?project=]`: the person's central Lead conversation (the same thread `/chat` renders, as structured
 * plain text, validated `ChatCard` blocks, and confirmable proposals — never HTML). Sends go to `POST /chat` and live
 * reply updates arrive on `GET /live?room=<room>` as `event: turn` and `event: change`. */
const crewPost = z.object({
  replies:z.int(),activeFiles:z.array(z.string()),settled:z.boolean().optional(),
  id:z.int(), board:z.int(), seq:z.int(), kind:CrewKindSchema, body:z.string(), files:z.array(z.string()),
  threadRoot:z.int().nullable(), toLane:z.string().nullable(), at:z.string(),
  author:z.discriminatedUnion("kind",[
    z.object({kind:z.literal("person"), name:z.string()}), z.object({kind:z.literal("lane"), lane:z.string()}),
    z.object({kind:z.literal("workflow"), card:z.int(), step:z.string()}), z.object({kind:z.literal("lead")}),
  ]),
  overlaps:z.array(z.object({lane:z.string(), path:z.string(), post:z.int()})),
});
export const leadChatSchema = z.object({
  leadId:z.string().optional(),
  crew:z.object({
    leadId:z.string(), next:z.int(), more:z.boolean(), nextJob:z.int().nullable(),
    /** Older messages end here. Absent once the first message is loaded. */
    before:z.int().optional(),
    groups:z.array(z.object({board:z.int(),job:z.string(),posts:z.array(crewPost)})),
    running:z.array(z.object({board:z.int(),task:z.string(),run:z.int(),provider:z.string(),title:z.string()})),
    meters:z.array(z.object({board:z.int(),job:z.string(),totalMicrousd:z.int().nullable(),taskMicrousd:z.int().nullable(),chatterMicrousd:z.int().nullable(),
      contextPercent:z.number().nullable(),
      /** This person may send one message to the Lead and this job's agents (`crew` on POST /chat). */
      everyone:z.literal(true).optional()})),
  }).optional(),
  opening: z.string().optional(),
  version,
  room: z.string(),
  session: z.number().int().nullable(),
  leadName: z.string(),
  canSend: z.boolean(),
  recovery: z.enum(["demo", "lead", "projects", "people", "chat"]).optional(),
  problem: z.string().nullable(),
  project: z.string().nullable(),
  busy: z.boolean(),
  pendingProposals: z.number().int(),
  queued: z.array(leadQueuedSchema),
  messages: z.array(leadMessageSchema),
  /** The person's earlier conversations (New conversation), newest first; `GET /engine/chat?past=<id>` opens one. */
  earlier: z.array(z.object({ id: z.number().int(), title: z.string(), place: z.string().nullable(), at: z.string() })).optional(),
  /** Set when this read is an earlier conversation: read only, `canSend` false. */
  past: z.object({ id: z.number().int(), title: z.string(), endedAt: z.string() }).nullable().optional(),
});

// ---- Automations ---------------------------------------------------------------------------------------------------

/** One trigger of an automation (flows-ui.ts automationsOf). Removed triggers are never sent. `canCheck`: Run now / Check
 * now runs it (an active polled trigger, a schedule that runs a script, a plane review; a plain schedule only fires when
 * due); `canPress`: an active button, whose `label` and `questions` are its form; `resumeRunsNow`: always false,
 * kept for older apps: turning a schedule on counts from its next time (flow-triggers.ts). Times are ISO. */
const automationTriggerSchema = z.object({
  id: z.number().int(),
  kind: z.string(),
  words: z.string(),
  state: z.enum(["active", "paused"]),
  nextAt: iso.nullable(),
  lastAt: iso.nullable(),
  lastOutcome: z.string().max(200).nullable(),
  failures: z.number().int(),
  canPress: z.boolean(),
  canCheck: z.boolean(),
  label: z.string().nullable(),
  questions: z.array(z.string()).nullable(),
  resumeRunsNow: z.boolean(),
});
/** `GET /engine/automations`: the flows the web /flows list shows (the projects the caller can see, at most 100), each
 * grouped as that list groups it. Pause, resume and run now post the canvas's own trigger forms,
 * POST /flows/<id>/triggers/<trigger>/{pause,resume,check,press}; `canAct` says whether this caller may (an approver
 * signed in through a browser or this computer's session). */
export const automationsSchema = z.object({
  version,
  canAct: z.boolean(),
  automations: z.array(z.object({
    id: z.number().int(),
    name: z.string(),
    project: z.string().nullable(),
    group: z.enum(["needs", "running", "on", "paused"]),
    starts: z.string(),
    nextAt: iso.nullable(),
    waiting: z.number().int(),
    inProgress: z.number().int(),
    trouble: z.string().nullable(),
    triggers: z.array(automationTriggerSchema),
  })),
});

// ---- Projects ------------------------------------------------------------------------------------------------------

const namedPathSchema = z.object({ name: z.string(), path: z.string() });
/** `GET /engine/projects` (the Mac app's project list): `projects` are the projects the caller can see, as the web's
 * Projects page lists them (pages.ts visibleProjects, with or without tasks), each with the name it shows. `found` are
 * git repositories on the server's disk that are not projects yet, from the folder picker's own look (pages.ts
 * foundRepos: the picker's places inside a projects folder, one level down, hidden folders and Toolroll's own left
 * out), at most 40 by name. Only for a caller who may add one: an approver signed in through a browser or this
 * computer's session whose account isn't limited to listed projects (`canAdd`); everyone else gets `found: []`. Adding
 * one posts the projects page's own form, POST /projects/open with `path`, which proves everything again. */
export const projectsSchema = z.object({
  version,
  canAdd: z.boolean(),
  projects: z.array(namedPathSchema),
  found: z.array(namedPathSchema).max(40),
});

/** A Direct Chat's agent: any agent id Toolroll knows (contracts/provider.ts PROVIDER_ID_VALUES), so a new agent is a
 * server change; clients keep an id they don't know as its string. */
export const directChatProviderSchema = z.enum(PROVIDER_ID_VALUES);
export const directChatPostureSchema = z.object({
  summary: z.string(),
  detail: z.string(),
  sandboxed: z.boolean(),
});
export const directChatToolSchema = z.object({
  id: z.string(),
  ordinal: z.number().int(),
  name: z.string(),
  detail: z.string(),
  status: z.enum(["running", "done", "error"]),
  updatedAt: iso,
});
export const directChatArtifactSchema = z.object({
  id: hex32,
  kind: z.enum(["output", "attachment"]),
  filename: z.string(),
  mimeType: z.string(),
  byteSize: z.number().int(),
  url: z.string(),
  sourcePath: z.string().nullable(),
  createdAt: iso,
});
export const directChatShipSummarySchema = z.object({
  id: hex32,
  seq: z.number().int(),
  mode: z.enum(["ship", "keep-branch"]),
  branch: z.string(),
  candidateSha: z.string(),
  state: z.enum(["kept", "imported", "armed", "completed", "merging", "merged", "cancelled", "failed"]),
  taskId: z.string().nullable(),
  prUrl: z.string().nullable(),
  detail: z.string().nullable(),
  createdAt: iso,
  stateAt: iso,
});
export const directChatUsageSchema = z.object({
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheCreationTokens: z.number().int(),
  thinkingTokens: z.number().int(),
  contextTokens: z.number().int(),
  contextWindow: z.number().int().nullable(),
  costUsd: z.number().nullable(),
});
export const directChatModelOptionSchema = z.object({
  provider: directChatProviderSchema,
  id: z.string(),
  label: z.string(),
  efforts: z.array(z.string()),
  defaultEffort: z.string().nullable(),
  contextWindow: z.number().int().nullable(),
});
export const directChatTimelineItemSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string() }),
  z.object({ kind: z.literal("tool"), id: z.string() }),
]);
export const directChatTurnSchema = z.object({
  secretCard: z.object({
    id: hex32, name: z.string(), label: z.string(), why: z.string().optional(), chat: z.string(), href: z.string(),
    localSaved: z.boolean().optional(), replaceAt: z.string().nullable().optional(),
    result: z.string().nullable(), local: z.string().nullable(), github: z.string().nullable(), replace: z.boolean().nullable(), reuse: z.string().nullable(),
    /** What to say while 1Password answers. Present only where this card can use 1Password. */
    onePassword: z.string().optional(),
    /** The person opened it without a name. Ask for one first and send it as `secretName`. */
    askName: z.literal(true).optional(),
  }).optional(),
  id: hex32,
  seq: z.number().int(),
  userPrompt: z.string(),
  switchedFromProvider: directChatProviderSchema.nullable(),
  status: z.enum(["running", "completed", "stopped", "failed", "interrupted"]),
  assistantText: z.string(),
  errorText: z.string().nullable(),
  failedPatch: z.string().optional(),
  createdAt: iso,
  finishedAt: iso.nullable(),
  usage: directChatUsageSchema.nullable(),
  tools: z.array(directChatToolSchema),
  artifacts: z.array(directChatArtifactSchema),
  timeline: z.array(directChatTimelineItemSchema).optional(),
});
export const directChatQueuedFollowUpSchema = z.object({
  requestId: hex32,
  prompt: z.string(),
  queuedAt: iso,
  held: z.string().nullable().optional(),
});
export const directChatSummarySchema = z.object({
  moveSaved: z.boolean().optional(),
  /** The Mac whose files wait for a review here before an agent starts. */
  moveHeld: z.string().optional(),
  seen: z.boolean().optional(),
  id: hex32,
  title: z.string(),
  project: z.string(),
  branch: z.string(),
  provider: directChatProviderSchema,
  modelId: z.string(),
  effort: z.string().nullable(),
  /** How the chat's agent is named (a Gemini chat is Gemini whichever way it runs), and the picker entry it sits under
   * (agent-thread/gemini-chat.ts directChatPickerProvider: `gemini` for an `antigravity` chat). Optional on the wire so
   * either side reads the other's older shape. */
  providerLabel: z.string().optional(),
  pickerProvider: directChatProviderSchema.optional(),
  posture: directChatPostureSchema,
  running: z.boolean(),
  lastStatus: z.enum(["running", "completed", "stopped", "failed", "interrupted"]).nullable(),
  changedFilesCount: z.number().int(),
  mainDirtyFiles: z.array(z.string()),
  usage: directChatUsageSchema.nullable(),
  createdAt: iso,
  updatedAt: iso,
  /** Chat and terminal are two views of one session: what this chat offers and who drives it. */
  sessionView: sessionViewSchema.optional(),
});
export const directChatsListSchema = z.object({
  version,
  available: z.boolean(),
  problem: z.string().nullable(),
  backgroundOn: z.boolean(),
  models: z.array(directChatModelOptionSchema),
  threads: z.array(directChatSummarySchema),
});
export const providerCommandCapabilitySchema = z.object({
  name: z.string(),
  description: z.string(),
  argsHint: z.string().nullable().optional(),
  opensInTerminal: z.boolean().optional(),
});
export const providerCapabilitiesSchema = z.object({
  provider: z.string(),
  source: z.enum(["live", "cached", "default"]),
  commands: z.array(providerCommandCapabilitySchema).optional(),
  models: z.array(z.object({ id: z.string(), label: z.string(), efforts: z.array(z.string()).optional(), defaultEffort: z.string().nullable().optional() })).optional(),
  skills: z.array(providerCommandCapabilitySchema).optional(),
  discoveredAt: z.string().nullable().optional(),
});
export const directChatSlashCommandSchema = z.object({
  name: z.string(),
  usage: z.string(),
  description: z.string(),
  kind: z.enum(["builtin", "skill", "provider", "terminal"]),
  opensInTerminal: z.boolean().optional(),
  argsHint: z.string().nullable().optional(),
});
export const directChatStepsSchema = z.object({
  steps: z.array(z.object({
    id: z.number().int(), summary: z.string(), scopeLabel: z.string().nullable(),
    outcome: z.string(), by: z.string().nullable(), at: z.string(),
  })),
  next: z.number().int().nullable(),
});

const turboRequestSchema = z.object({ id:z.number().int(),digest:z.string(),title:z.string(),reason:z.string(),detail:z.string(),hidden:z.boolean(),askedAt:z.string() });
export const directChatGuardrailsSchema = z.object({
  state: z.enum(["off","on","paused"]), governed: z.boolean(), scopes: z.array(z.object({ id:z.string(),label:z.string() })),
  line:z.string(),note:z.string().nullable(),canPause:z.boolean(),canResume:z.boolean(),autoCount:z.number().int(),
  pending:z.array(turboRequestSchema),
});

/** What waits in a Direct Chat, in the order it goes out. Sent only when asked for (`?queue=1`): an older client refuses fields it doesn't know. */
export const directChatQueueSchema = z.object({
  /** Send it back with a change. A change made to an older list is refused. */
  revision: hex32,
  /** What a message sent during a reply does: joins it now, or waits for the next one. */
  standard: z.enum(["now", "next"]),
  /** What "Send now" would do to this chat's reply: join it, stop it first, or nothing because it can't be used. */
  now: z.enum(["join", "stop", "none"]),
  items: z.array(z.object({
    id: hex32, text: z.string(),
    /** Who wrote it. "other": it doesn't say, so it isn't shown as the person's own. */
    from: z.enum(["person", "lead", "other"]),
    queuedAt: iso, state: z.enum(["waiting", "sending", "read", "held", "unsure"]),
    /** Only its own writer edits a message. `canChange` moves or removes it. */
    canEdit: z.boolean(), canChange: z.boolean(),
  })),
  held: z.object({ code: z.enum(["stopped", "failed", "interrupted", "restarted", "access", "switch", "refused"]), words: z.string() }).nullable(),
  /** When Toolroll goes on by itself. */
  resumesAt: iso.nullable(),
  switch: z.object({ provider: directChatProviderSchema, modelId: z.string(), effort: z.string().nullable(), held: z.string().nullable() }).nullable(),
  /** Something was waiting here that can't be read. `act: "dismiss"` puts this away. */
  unread: z.string().nullable(),
});
export const directChatDetailSchema = z.object({
  opening: z.string().optional(),
  version,
  room: z.string(),
  thread: directChatSummarySchema,
  turns: z.array(directChatTurnSchema),
  attachments: z.array(directChatArtifactSchema),
  ships: z.array(directChatShipSummarySchema),
  diff: z.object({
    changedFiles: z.array(z.string()),
    diffText: z.string(),
    dirty: z.boolean(),
    /** The last read of the chat's copy failed (direct-chat.ts refreshDiffCache): the files are what an earlier read saw,
     * or none when none was ever read — never "no changes". Absent after a read that worked. */
    unread: z.literal(true).optional(),
  }),
  /** Chat and terminal are two views of one session: what this chat offers and who drives it. */
  sessionView: sessionViewSchema.optional(),
  queuedFollowUp: directChatQueuedFollowUpSchema.nullable().optional(),
  queue: directChatQueueSchema.optional(),
  /** The request ids this chat already has, sent with `queue`. A client whose answer was lost learns here that its message arrived. */
  arrived: z.array(hex32).optional(),
  slashCommands: z.array(directChatSlashCommandSchema).optional(),
  providerCapabilities: providerCapabilitiesSchema.optional(),
  guardrails: directChatGuardrailsSchema.nullish(),
});
export const directChatShipPreviewSchema = z.object({
  version,
  threadId: hex32,
  mode: z.enum(["ship", "keep-branch"]),
  canAutoMerge: z.boolean(),
  autoMergeReason: z.string().nullable(),
  termsDigest: hex32,
  title: z.string(),
  goal: z.string(),
  baseSha: z.string(),
  branch: z.string(),
  changedFiles: z.array(z.string()),
  checkCommand: z.string().nullable(),
  githubRepo: z.string().nullable(),
  githubBase: z.string().nullable(),
  mergeSummary: z.string(),
});
export const directChatShippedSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    ship: directChatShipSummarySchema,
    said: z.string(),
  }),
  z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() }),
]);
export const directChatAttachedSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    artifact: directChatArtifactSchema,
    cloneRelativePath: z.string().nullable(),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const directChatPastedSecretSchema = z.object({ start: z.number().int(), length: z.number().int(), name: z.string().optional(), sendAnyway: z.string() });
export const directChatStartedSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    threadId: hex32,
    turnId: hex32.nullable(),
    room: z.string(),
    queued: z.boolean().optional(),
    queuedFollowUp: directChatQueuedFollowUpSchema.optional(),
    slashCommand: z.object({
      command: z.string(),
      kind: z.enum(["builtin", "skill", "provider", "terminal"]),
      message: z.string(),
      opensInTerminal: z.boolean().optional(),
      terminalUrl: z.string().optional(),
      reviewPath: z.string().optional(),
    }).optional(),
  }),
  z.object({
    ok: z.literal(false), error: z.string(), code: z.string().optional(),
    /** Only for a client that sent `askSecrets`. The message holds a key and nothing was sent or saved. `start` and
     * `length` say where it is in `prompt`, in UTF-16 units. `name` is what to call it on a card, absent when a card
     * can't take it. `sendAnyway` sends this exact message with this same `request`. */
    pastedSecret: directChatPastedSecretSchema.optional(),
  }),
]);
/** A change to what waits. A refusal says what waits now, so the client can show it. */
export const directChatQueueChangedSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), queue: directChatQueueSchema }),
  z.object({
    ok: z.literal(false), error: z.string(), code: z.string().optional(), queue: directChatQueueSchema.optional(),
    /** An edit that holds a key, as in `directChatStarted`. Nothing was changed. */
    pastedSecret: directChatPastedSecretSchema.optional(),
  }),
]);
/** 1Password's items for one open card or, for an item's id, the fields to choose from. A field's id is
 * what the answer sends as `secretRef`. */
export const directChatSecretChoicesSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), choices: z.array(z.object({ id: z.string(), name: z.string(), vault: z.string().optional() })) }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export const directChatMutatedSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), said: z.string() }),
  z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() }),
]);

export const taskResultReportItemSchema = z.object({
  title: z.string(),
  why: z.string(),
  url: z.string(),
  image: z.string().nullable(),
});

export const taskResultReportFollowUpSchema = z.object({
  title: z.string(),
  goal: z.string(),
});

export const taskResultReportShotSchema = z.object({
  file: z.string(),
  caption: z.string(),
  url: z.string(),
  artifactUrl: z.string().nullable(),
  problem: z.string().nullable(),
});

export const taskResultReportSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    title: z.string(),
    summary: z.string(),
    document: z.string(),
    truncated: z.boolean(),
    items: z.array(taskResultReportItemSchema),
    followUps: z.array(taskResultReportFollowUpSchema),
    shots: z.array(taskResultReportShotSchema),
  }),
  z.object({
    ok: z.literal(false),
    problem: z.string(),
  }),
]);

export const taskResultHandoffSchema = z.object({
  conclusion: z.string(),
  changes: z.array(z.string()),
  verification: z.array(z.string()),
  followUps: z.array(z.string()),
  decisions: z.array(z.string()),
  assumptions: z.array(z.string()),
  notDone: z.array(z.string()),
  risks: z.array(z.string()),
});

export const taskResultScreenshotSchema = z.object({
  caption: z.string(),
  path: z.string(),
  url: z.string(),
});

/** `GET /t/<task>/result[?run=<id>]`: the task's human-readable verified deliverable (scout report, builder handoff, and verified screenshots). */
export const taskResultSchema = z.object({
  evidence: resultEvidenceSchema.optional(),
  version,
  task: z.string(),
  deliverable: z.enum(["code", "report"]),
  run: z.number().int().nullable(),
  role: z.string().nullable(),
  outcome: z.string().nullable(),
  verdict: z.string().nullable(),
  summary: z.string().nullable(),
  report: taskResultReportSchema.nullable(),
  handoff: taskResultHandoffSchema.nullable(),
  screenshots: z.array(taskResultScreenshotSchema),
  revision: z.string().nullable().optional(),
  proof: z.array(z.object({ label: z.string(), result: z.string(), artifact: z.number().int().nullable() })).optional(),
  unavailableScreens: z.number().int().optional(),
});

// ---- Local-owner link redemption ------------------------------------------------------------------------------------

/** `POST /login/once` (application/json `{ "code": "<the link's code>" }`): the local owner's session for a terminal
 * client. The cookie, CSRF token and mutation key are for that client's memory only; the response is no-store. */
export const linkRedemptionSchema = z.object({
  version,
  account: z.string(),
  cookie: z.object({ name: z.string(), value: z.string().regex(/^[0-9a-f]{64}$/) }),
  csrf: z.string().regex(/^[0-9a-f]{64}$/),
  /** The mutation key (header x-toolroll-key), bound to this console start (`epoch`). */
  key: z.string().regex(/^[0-9a-f]{64}$/),
  epoch: z.string(),
  /** Whether the account has a password yet (password-onboarding.md): the Mac app offers to set one when it hasn't.
   * Optional: an older console doesn't say. */
  passwordSet: z.boolean().optional(),
});
/** What a terminal client posts to `POST /login/once`: the link's code, nothing else. */
export const linkRedemptionRequestSchema = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
// ---- Roadmap (one server contract across Web, Mac, iOS/iPadOS, and TUI) ---------------------------------------------

const roadmapActorSchema = z.strictObject({
  person: z.string(),
  agent: z.string().nullable(),
});

const roadmapLabelSchema = z.strictObject({
  k: z.string(),
  v: z.string(),
});

const roadmapLinkSchema = z.strictObject({
  label: z.string(),
  url: z.string(),
});

const roadmapStatusToneSchema = z.enum(["", "needs", "ask", "live", "done", "failed"]);

const roadmapTaskPrStatusSchema = z.strictObject({
  prNumber: z.number().int().positive().nullable(),
  prUrl: z.string().nullable(),
  state: z.enum(ROADMAP_TASK_PR_STATES),
  label: z.string(),
  tone: roadmapStatusToneSchema,
  ciState: z.enum(["passed", "running", "failed"]).nullable(),
  passedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  failedNames: z.array(z.string()),
});

const roadmapQueueMetaSchema = z.strictObject({
  tier: z.enum(ROADMAP_QUEUE_TIERS).nullable(),
  track: z.string().nullable(),
  soWhat: z.string().nullable(),
  effort: z.enum(ROADMAP_QUEUE_EFFORTS).nullable(),
  approval: z.enum(ROADMAP_QUEUE_APPROVALS).nullable(),
  buildState: z.enum(ROADMAP_QUEUE_BUILD_STATES).nullable(),
  waitingOn: z.string().nullable(),
  pageId: z.string().nullable(),
});

const roadmapLinkedTaskSchema = z.strictObject({
  taskId: z.string(),
  title: z.string(),
  relation: z.enum(ROADMAP_TASK_RELATIONS),
  state: z.string(),
  statusWord: z.string(),
  statusTone: roadmapStatusToneSchema,
  needsYou: z.boolean(),
  href: z.string(),
  pr: roadmapTaskPrStatusSchema.optional(),
});

const roadmapMarkdownInlineSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({ kind: z.literal("bold"), text: z.string() }),
  z.strictObject({ kind: z.literal("code"), text: z.string() }),
  z.strictObject({ kind: z.literal("link"), label: z.string(), url: z.string() }),
]);

const roadmapMarkdownListItemSchema = z.strictObject({
  value: z.number().int().optional(),
  pieces: z.array(roadmapMarkdownInlineSchema),
});

const roadmapMarkdownBlockSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("paragraph"), lines: z.array(z.array(roadmapMarkdownInlineSchema)) }),
  z.strictObject({ kind: z.literal("list"), ordered: z.boolean(), items: z.array(roadmapMarkdownListItemSchema) }),
  z.strictObject({ kind: z.literal("code"), lang: z.string(), code: z.string() }),
]);

const roadmapCardFields = {
  id: z.string(),
  version: z.number().int().positive(),
  boardId: z.string(),
  columnId: z.string(),
  parentItemId: z.string().nullable(),
  parentTitle: z.string().nullable(),
  repo: z.string().nullable(),
  projectName: z.string().nullable(),
  schemaId: z.string(),
  title: z.string(),
  priority: z.number().int().min(0).max(3),
  assignee: z.string().nullable(),
  dueAt: iso.nullable(),
  labels: z.array(roadmapLabelSchema),
  extraLabelsCount: z.number().int().nonnegative(),
  linkedTasks: z.array(roadmapLinkedTaskSchema),
  extraTasksCount: z.number().int().nonnegative(),
  needsYou: z.boolean(),
  subItemsTotal: z.number().int().nonnegative(),
  subItemsDone: z.number().int().nonnegative(),
  blockedByCount: z.number().int().nonnegative(),
  commentsCount: z.number().int().nonnegative(),
  createdVia: z.enum(ROADMAP_CREATED_VIA),
  contentProvenance: z.enum(ROADMAP_PROVENANCE),
  actor: roadmapActorSchema,
  position: z.number(),
  queue: roadmapQueueMetaSchema.optional(),
  createdAt: iso,
  updatedAt: iso,
  completedAt: iso.nullable(),
  archivedAt: iso.nullable(),
};

const roadmapCardSchema = z.strictObject(roadmapCardFields);

const roadmapColumnSummarySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: z.enum(ROADMAP_COLUMN_ROLES),
  wipLimit: z.number().int().min(1).max(999).nullable(),
  position: z.number(),
});

const roadmapColumnViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: z.enum(ROADMAP_COLUMN_ROLES),
  wipLimit: z.number().int().min(1).max(999).nullable(),
  position: z.number(),
  totalCount: z.number().int().nonnegative(),
  shownCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  items: z.array(roadmapCardSchema),
});

const roadmapGroupViewSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: z.enum(ROADMAP_COLUMN_ROLES).nullable(),
  wipLimit: z.number().int().min(1).max(999).nullable(),
  isColumn: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  shownCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  items: z.array(roadmapCardSchema),
});

const roadmapBoardSummarySchema = z.strictObject({
  id: z.string(),
  repo: z.string().nullable(),
  name: z.string(),
  agentInboxColumnId: z.string(),
  statusSync: z.boolean(),
});

const roadmapProjectOptionSchema = z.strictObject({
  path: z.string(),
  name: z.string(),
});

export const roadmapBoardSchema = z.strictObject({
  version,
  board: roadmapBoardSummarySchema,
  columns: z.array(roadmapColumnViewSchema),
  groups: z.array(roadmapGroupViewSchema).optional(),
  projects: z.array(roadmapProjectOptionSchema),
  latestSeq: z.number().int().nonnegative(),
  canEdit: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  shownCount: z.number().int().nonnegative(),
});

export const roadmapColumnPageSchema = z.strictObject({
  version,
  boardId: z.string(),
  columnId: z.string(),
  items: z.array(roadmapCardSchema),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  reset: z.boolean().optional(),
});

const roadmapDepSchema = z.strictObject({
  itemId: z.string(),
  title: z.string(),
  columnId: z.string(),
  kind: z.enum(ROADMAP_DEP_KINDS),
  direction: z.enum(["outbound", "inbound"]),
});

const roadmapCommentSchema = z.strictObject({
  id: z.number().int().positive(),
  body: z.string(),
  blocks: z.array(roadmapMarkdownBlockSchema),
  actor: roadmapActorSchema,
  contentProvenance: z.enum(ROADMAP_PROVENANCE),
  createdAt: iso,
});

const roadmapEventSchema = z.strictObject({
  seq: z.number().int().positive(),
  boardId: z.string(),
  itemId: z.string().nullable(),
  repo: z.string().nullable(),
  kind: z.enum(ROADMAP_EVENT_KINDS),
  actor: roadmapActorSchema,
  detail: z.record(z.string(), z.string()),
  createdAt: iso,
});

const roadmapItemDetailObjectSchema = z.strictObject({
  ...roadmapCardFields,
  body: z.string(),
  bodyBlocks: z.array(roadmapMarkdownBlockSchema),
  links: z.array(roadmapLinkSchema),
  allLabels: z.array(roadmapLabelSchema),
  allLinkedTasks: z.array(roadmapLinkedTaskSchema),
  fields: z.record(z.string(), z.string()),
  retiredFieldValues: z.record(z.string(), z.string()).optional(),
  sourceRef: z.string().nullable(),
  archiveReason: z.string().nullable(),
  archivedBy: z.string().nullable(),
});

export const roadmapItemDetailSchema = z.strictObject({
  version,
  item: roadmapItemDetailObjectSchema,
  columns: z.array(roadmapColumnSummarySchema),
  subItems: z.array(roadmapCardSchema),
  deps: z.array(roadmapDepSchema),
  comments: z.array(roadmapCommentSchema),
  activity: z.array(roadmapEventSchema),
  projects: z.array(roadmapProjectOptionSchema),
  canEdit: z.boolean(),
  canPromote: z.boolean(),
});

export const roadmapEventsSchema = z.strictObject({
  version,
  boardId: z.string(),
  events: z.array(roadmapEventSchema),
  latestSeq: z.number().int().nonnegative(),
});

const roadmapSchemaFieldSchema = z.strictObject({
  name: z.string(),
  kind: z.enum(["text", "number", "enum", "date", "person"]),
  required: z.boolean(),
  values: z.array(z.string()).optional(),
});

const roadmapSchemaDefSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  fields: z.array(roadmapSchemaFieldSchema),
});

const roadmapLimitsSchema = z.strictObject({
  title: z.number().int().positive(),
  body: z.number().int().positive(),
  comment: z.number().int().positive(),
  maxLabelsPerItem: z.number().int().positive(),
  maxDepsPerItem: z.number().int().positive(),
  maxLinksPerItem: z.number().int().positive(),
  maxBulkItems: z.number().int().positive(),
});

export const roadmapSchemaReadSchema = z.strictObject({
  version,
  board: roadmapBoardSummarySchema,
  columns: z.array(roadmapColumnSummarySchema),
  allowedRepos: z.array(roadmapProjectOptionSchema),
  schemas: z.array(roadmapSchemaDefSchema),
  labelConvention: z.string(),
  limits: roadmapLimitsSchema,
});

export const roadmapMutatedSchema = z.strictObject({
  version,
  ok: z.boolean(),
  error: z.string().nullable(),
  message: z.string().nullable(),
  itemId: z.string().nullable(),
  itemVersion: z.number().int().positive().nullable(),
  seq: z.number().int().positive().nullable(),
  affected: z.number().int().nonnegative(),
  replayed: z.boolean(),
});

const roadmapPromoteAcceptanceSchema = z.strictObject({
  id: z.string(),
  statement: z.string(),
  how: z.string().nullable(),
  evidence: z.array(z.string()),
});

export const roadmapPromotePreviewSchema = z.strictObject({
  version,
  itemId: z.string(),
  itemVersion: z.number().int().positive(),
  boardId: z.string(),
  proposalDigest: z.string().regex(/^[0-9a-f]{64}$/),
  repo: z.string().nullable(),
  title: z.string(),
  goal: z.string(),
  outOfScope: z.string().nullable(),
  touches: z.array(z.string()),
  acceptance: z.array(roadmapPromoteAcceptanceSchema),
  contentProvenance: z.enum(ROADMAP_PROVENANCE),
  createdVia: z.enum(ROADMAP_CREATED_VIA),
  quarantined: z.boolean(),
  planning: z.enum(["auto", "required", "skip"]),
  deliverable: z.enum(["branch", "report"]),
  checks: z.enum(["full", "quick", "off"]).nullable(),
  existingTaskIds: z.array(z.string()),
  requiresAdditionalAck: z.boolean(),
  allowAdditionalTask: z.boolean(),
  projects: z.array(roadmapProjectOptionSchema),
});

export const roadmapPromotedSchema = z.strictObject({
  version,
  ok: z.boolean(),
  error: z.string().nullable(),
  message: z.string().nullable(),
  itemId: z.string(),
  taskId: z.string().nullable(),
  taskHref: z.string().nullable(),
  replayed: z.boolean(),
});

const roadmapDisplayOptionsWireSchema = z.strictObject({
  layout: z.enum(["board", "list"]),
  grouping: z.enum(ROADMAP_GROUPING_VALUES),
  groupLabelKey: z.string(),
  subGrouping: z.enum(ROADMAP_SUBGROUPING_VALUES),
  ordering: z.enum(ROADMAP_ORDERING_VALUES),
  orderCompletedByRecency: z.boolean(),
  showCompleted: z.enum(["all", "hide"]),
  showSubItems: z.boolean(),
  showEmptyGroups: z.boolean(),
  properties: z.array(z.enum(ROADMAP_DISPLAY_PROPERTIES)),
});

const roadmapFilterSpecWireSchema = z.strictObject({
  q: z.string().optional(),
  columns: z.array(z.string()).optional(),
  priorities: z.array(z.number().int().min(0).max(3)).optional(),
  labels: z.array(z.string()).optional(),
  provenances: z.array(z.enum(ROADMAP_PROVENANCE)).optional(),
  actor: z.string().optional(),
  createdVia: z.array(z.enum(ROADMAP_CREATED_VIA)).optional(),
  blocked: z.enum(["only", "unblocked"]).optional(),
  hasSubItems: z.boolean().optional(),
  due: z.enum(["overdue", "week", "has", "none"]).optional(),
  repo: z.string().optional(),
  hasLinks: z.enum(["any", "needs-you", "none"]).optional(),
  schemas: z.array(z.string()).optional(),
  includeArchived: z.boolean().optional(),
});

const roadmapSavedViewSpecWireSchema = z.strictObject({
  display: roadmapDisplayOptionsWireSchema,
  filter: roadmapFilterSpecWireSchema,
});

const roadmapSavedViewWireSchema = z.strictObject({
  id: z.string(),
  boardId: z.string(),
  name: z.string(),
  owner: z.string().nullable(),
  shared: z.boolean(),
  isDefault: z.boolean(),
  spec: roadmapSavedViewSpecWireSchema,
  updatedAt: iso,
});

const roadmapBoardOptionWireSchema = z.strictObject({
  id: z.string(),
  repo: z.string().nullable(),
  name: z.string(),
  itemCount: z.number().int().nonnegative(),
});

const roadmapIngestNoticeWireSchema = z.strictObject({
  cappedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  latestNote: z.string().nullable(),
});

export const roadmapViewsSchema = z.strictObject({
  version,
  boardId: z.string(),
  views: z.array(roadmapSavedViewWireSchema),
  defaultDisplay: roadmapDisplayOptionsWireSchema.nullable(),
  boards: z.array(roadmapBoardOptionWireSchema),
  schemas: z.array(roadmapSchemaDefSchema),
  ingestNotice: roadmapIngestNoticeWireSchema.nullable(),
});

export const roadmapFilterPreviewSchema = z.strictObject({
  version,
  prompt: z.string(),
  explanation: z.string(),
  filter: roadmapFilterSpecWireSchema,
  matchCount: z.number().int().nonnegative(),
  unrecognized: z.array(z.string()),
});

const roadmapImportPreviewItemWireSchema = z.strictObject({
  index: z.number().int().positive(),
  title: z.string(),
  body: z.string(),
  columnId: z.string(),
  columnName: z.string(),
  priority: z.number().int().min(0).max(3),
  labels: z.array(roadmapLabelSchema),
  schemaId: z.string(),
  valid: z.boolean(),
  problem: z.string().nullable(),
});

export const roadmapImportSchema = z.strictObject({
  version,
  boardId: z.string(),
  repo: z.string().nullable(),
  applied: z.boolean(),
  items: z.array(roadmapImportPreviewItemWireSchema),
  validCount: z.number().int().nonnegative(),
  invalidCount: z.number().int().nonnegative(),
  createdIds: z.array(z.string()),
  warnings: z.array(z.string()),
});

export const roadmapSplitSchema = z.strictObject({
  version,
  ok: z.boolean(),
  error: z.string().nullable(),
  message: z.string().nullable(),
  boardId: z.string().nullable(),
  repo: z.string().nullable(),
  name: z.string().nullable(),
  movedItems: z.number().int().nonnegative(),
  alreadyExisted: z.boolean(),
});

// ---- Swipe to decide deck (`GET /engine/decide/deck`, Companion `decide.deck`) -------------------------------------

const decideChoiceSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  consequence: z.string().nullable(),
  tone: z.enum(DECIDE_CHOICE_TONES),
  destructive: z.boolean(),
  swipeAllowed: z.boolean(),
  blockCode: z.enum(DECIDE_SWIPE_BLOCK_CODES).nullable(),
  reason: z.string().nullable(),
  requiresAuth: z.enum(DECIDE_AUTH_KINDS),
  opensPrompt: z.enum(DECIDE_PROMPT_KINDS),
  actKind: z.enum(DECIDE_ACT_KINDS),
  endpoint: z.string().nullable(),
  taskId: z.string().nullable(),
  runId: z.number().int().positive().nullable(),
  decisionId: z.number().int().positive().nullable(),
  optionId: z.string().nullable(),
  holdId: z.number().int().positive().nullable(),
  incidentId: z.number().int().positive().nullable(),
  roadmapItemId: z.string().nullable(),
  roadmapVersion: z.number().int().positive().nullable(),
  targetColumnId: z.string().nullable(),
  digest: z.string().nullable(),
  batch: z.string().nullable(),
  source: z.string().nullable(),
  withAcceptance: z.boolean(),
});

const decideCardSchema = z.strictObject({
  evidence: resultEvidenceSchema.optional(),
  id: z.string(),
  kind: z.enum(DECIDE_CARD_KINDS),
  source: z.enum(DECIDE_CARD_SOURCES),
  title: z.string(),
  summary: z.string().nullable(),
  project: z.string().nullable(),
  repo: z.string().nullable(),
  age: z.string(),
  at: iso.nullable(),
  href: z.string(),
  chip: z.string(),
  chipTone: z.enum(DECIDE_CHIP_TONES),
  facts: z.array(z.string()),
  caveats: z.array(z.string()),
  swipeAllowed: z.boolean(),
  blockCode: z.enum(DECIDE_SWIPE_BLOCK_CODES).nullable(),
  reason: z.string().nullable(),
  requiresAuth: z.enum(DECIDE_AUTH_KINDS),
  mainChoice: decideChoiceSchema.nullable(),
  otherChoices: z.array(decideChoiceSchema),
  upChoice: decideChoiceSchema.nullable(),
  taskId: z.string().nullable(),
  roadmapItemId: z.string().nullable(),
  roadmapBoardId: z.string().nullable(),
  roadmapVersion: z.number().int().positive().nullable(),
  isPaid: z.boolean(),
  hasSecurityFinding: z.boolean(),
  alreadyAnswered: z.boolean(),
  hasUnansweredRequiredQuestion: z.boolean(),
  agentQuote: agentReportQuoteSchema.nullable().optional(),
  seen: z.boolean().optional(),
  /** Which of its words an agent wrote. The rest are Toolroll's own. */
  quoted: z.array(z.enum(["title", "summary", "risk"])).optional(),
  rootId: z.string().optional(),
  familyStamp: z.string().optional(),
  provider: z.string().optional(),
  risk: z.string().max(160).optional(),
  size: z.string().max(80).optional(),
  terms: z.string().optional(),
  passkeyFor: z.string().optional(),
  request: turboRequestSchema.optional(),
});

export const roadmapRankedItemSchema = z.strictObject({
  ...roadmapCardFields,
  rank: z.number().int().positive(),
  columnName: z.string(),
  columnRole: z.enum(ROADMAP_COLUMN_ROLES),
});

export const roadmapRankedSchema = z.strictObject({
  version,
  board: roadmapBoardSummarySchema,
  items: z.array(roadmapRankedItemSchema),
  totalCount: z.number().int().nonnegative(),
  canEdit: z.boolean(),
});

const roadmapQueueSnapshotSchema = z.strictObject({
  rank: z.number().int().positive().nullable(),
  columnId: z.string(),
  position: z.number(),
  tier: z.enum(ROADMAP_QUEUE_TIERS).nullable(),
  approval: z.enum(ROADMAP_QUEUE_APPROVALS).nullable(),
});

export const roadmapReorderProposalReadSchema = z.strictObject({
  version,
  ok: z.boolean(),
  applied: z.boolean(),
  itemId: z.string(),
  itemVersion: z.number().int().positive(),
  diff: z.strictObject({
    itemId: z.string(),
    title: z.string(),
    before: roadmapQueueSnapshotSchema,
    after: roadmapQueueSnapshotSchema,
  }),
  rationale: z.string(),
  card: decideCardSchema,
});

export const roadmapBatchReadSchema = z.strictObject({
  version,
  ok: z.boolean(),
  applied: z.boolean(),
  boardId: z.string(),
  releaseBranch: z.string().nullable(),
  itemIds: z.array(z.string()),
  unapprovedIds: z.array(z.string()),
  rationale: z.string(),
  card: decideCardSchema,
});

export const decideDeckSchema = z.strictObject({
  version,
  generatedAt: iso,
  project: z.string().nullable(),
  projectName: z.string(),
  totalCount: z.number().int().nonnegative(),
  needsYouCount: z.number().int().nonnegative(),
  roadmapInboxCount: z.number().int().nonnegative(),
  canAct: z.boolean(),
  undoWindowMs: z.number().int().positive(),
  room: z.string(),
  hasMore: z.boolean().optional(),
  nextCursor: z.string().nullable().optional(),
  cards: z.array(decideCardSchema),
});

/** The Needs-you tray (chat-v2.md V2-B1): the deck's items as the deck decided them, plus the lead's own asks. */
const trayItemSchema = z.strictObject({
  id: z.string(),
  authority: z.enum(["approval", "question", "open"]),
  title: z.string(),
  line: z.string().nullable(),
  project: z.string().nullable(),
  at: iso.nullable(),
  href: z.string(),
  route: z.string().nullable(),
  options: z.array(z.string()),
  saveable: z.boolean(),
  threadKey: z.string().nullable(),
  lead: z.string().nullable(),
  card: decideCardSchema.nullable(),
  draft: z.strictObject({ payload: z.strictObject({ option: z.number().int().nonnegative().nullable(), text: z.string().nullable() }), updatedAt: iso, expiresAt: iso }).nullable(),
});
export const chatTraySchema = z.strictObject({
  version,
  generatedAt: iso,
  project: z.string().nullable(),
  threadKey: z.string().nullable(),
  items: z.array(trayItemSchema),
  counts: z.strictObject({
    needsYou: z.number().int().nonnegative(),
    chat: z.number().int().nonnegative(),
    approvals: z.number().int().nonnegative(),
    questions: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  staleDrafts: z.array(z.string()),
});

/** One thread's timeline window (chat-v2.md V2-A2): `GET /engine/chat/thread/<key>`. Messages carry the blocks the
 * console renders (the same shapes as a Roadmap item's body), the lead's cards as `GET /engine/chat` sends them, and
 * their files. Asides are people's words no model sees; pins are the lead's living status; decisions sit under the
 * message that asked. */
const threadSenderSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("person"), name: z.string() }),
  z.strictObject({ kind: z.literal("lead"), leadId: z.string().nullable(), name: z.string() }),
  z.strictObject({ kind: z.literal("agent"), provider: z.string(), model: z.string().nullable() }),
]);
const threadBlockSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("paragraph"), lines: z.array(z.array(roadmapMarkdownInlineSchema)) }),
  z.strictObject({ kind: z.literal("list"), ordered: z.boolean(), items: z.array(roadmapMarkdownListItemSchema) }),
  z.strictObject({ kind: z.literal("code"), lang: z.string(), code: z.string() }),
  z.strictObject({ kind: z.literal("steer"), path: z.string(), line: z.string(), removed: z.boolean(), run: z.string(), code: z.string(), comment: z.string() }),
]);
const threadAttachmentSchema = z.strictObject({ id: z.string(), filename: z.string(), mime: z.string(), bytes: z.number().int().nonnegative() });
const threadItemSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("message"), key: z.string(), sender: threadSenderSchema, text: z.string(), at: iso, origin: z.string(), pending: z.literal(true).optional(),
    pageRefs: z.array(pageRefSchema).optional(), blocks: z.array(threadBlockSchema), cards: z.array(leadChatCardSchema), attachments: z.array(threadAttachmentSchema) }),
  z.strictObject({ kind: z.literal("aside"), key: z.string(), sender: threadSenderSchema, text: z.string(), at: iso, replyTo: z.string().nullable() }),
  z.strictObject({ kind: z.literal("pin"), key: z.string(), pinKind: z.enum(["status", "digest"]), sender: threadSenderSchema, text: z.string(), at: iso, editedAt: iso, revision: z.number().int().positive() }),
  z.strictObject({ kind: z.literal("decision"), key: z.string(), anchorId: z.number().int(), decisionKind: z.enum(["decision", "proposal", "lead_ask", "acp_request"]), refId: z.string(), underMessageKey: z.string().nullable(),
    question: z.string(), options: z.array(z.string()), state: z.enum(["open", "answered", "dismissed", "overtaken"]), answeredBy: z.string().nullable(), at: iso, href: z.string().nullable() }),
]);
export const chatThreadSchema = z.strictObject({
  version,
  thread: z.string(),
  threads: z.array(z.string()),
  role: z.enum(["owner", "viewer", "contributor", "manager"]),
  leadName: z.string(),
  items: z.array(threadItemSchema),
  older: z.string().nullable(),
  newer: z.string().nullable(),
  /** Where this person has read to, or null when never marked. */
  readMark: z.strictObject({ key: z.string(), at: iso }).nullable(),
});
export type ChatThread = z.infer<typeof chatThreadSchema>;
export type ChatThreadItem = z.infer<typeof threadItemSchema>;

// Roadmap engine request bodies (wire JSON)
export const roadmapCreateWireRequestSchema = z.strictObject({
  boardId: z.string().optional(),
  columnId: z.string().optional(),
  parentItemId: z.string().nullable().optional(),
  repo: z.string().nullable().optional(),
  schemaId: z.string().optional(),
  title: z.string(),
  body: z.string().optional(),
  priority: z.number().int().min(0).max(3).optional(),
  assignee: z.string().nullable().optional(),
  dueAt: iso.nullable().optional(),
  links: z.array(roadmapLinkSchema).optional(),
  labels: z.array(z.string()).optional(),
  fields: z.record(z.string(), z.string()).optional(),
  sourceRef: z.string().nullable().optional(),
  dedupeKey: z.string().nullable().optional(),
  idempotencyKey: z.string().optional(),
});

export const roadmapUpdateWireRequestSchema = z.strictObject({
  version: z.number().int().positive().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  priority: z.number().int().min(0).max(3).optional(),
  assignee: z.string().nullable().optional(),
  dueAt: iso.nullable().optional(),
  repo: z.string().nullable().optional(),
  links: z.array(roadmapLinkSchema).optional(),
  fields: z.record(z.string(), z.string()).optional(),
  archived: z.boolean().optional(),
  archiveReason: z.string().nullable().optional(),
});

export const roadmapMoveWireRequestSchema = z.strictObject({
  columnId: z.string(),
  beforeItemId: z.string().nullable().optional(),
  afterItemId: z.string().nullable().optional(),
  position: z.number().optional(),
  version: z.number().int().positive().optional(),
});

export const roadmapLabelsWireRequestSchema = z.strictObject({
  add: z.array(z.string()).optional(),
  remove: z.array(z.string()).optional(),
});

export const roadmapDepsWireRequestSchema = z.strictObject({
  action: z.enum(["add", "remove"]),
  kind: z.enum(ROADMAP_DEP_KINDS),
  targetItemId: z.string(),
});

export const roadmapCommentWireRequestSchema = z.strictObject({
  body: z.string(),
  idempotencyKey: z.string().optional(),
});

export const roadmapLinkWireRequestSchema = z.strictObject({
  taskId: z.string(),
  relation: z.enum(ROADMAP_TASK_RELATIONS).optional(),
  unlink: z.boolean().optional(),
});

export const roadmapBulkWireRequestSchema = z.strictObject({
  itemIds: z.array(z.string()),
  columnId: z.string().optional(),
  priority: z.number().int().min(0).max(3).optional(),
  addLabels: z.array(z.string()).optional(),
  removeLabels: z.array(z.string()).optional(),
  archive: z.boolean().optional(),
  archiveReason: z.string().nullable().optional(),
});

export const roadmapPromotePreviewWireRequestSchema = z.strictObject({
  repo: z.string().nullable().optional(),
  title: z.string().optional(),
  goal: z.string().optional(),
  outOfScope: z.string().nullable().optional(),
  touches: z.array(z.string()).optional(),
  acceptance: z.array(roadmapPromoteAcceptanceSchema).optional(),
  planning: z.enum(["auto", "required", "skip"]).optional(),
  deliverable: z.enum(["branch", "report"]).optional(),
  checks: z.enum(["full", "quick", "off"]).nullable().optional(),
  allowAdditionalTask: z.boolean().optional(),
});

export const roadmapPromoteWireRequestSchema = z.strictObject({
  itemVersion: z.number().int().positive(),
  proposalDigest: z.string().regex(/^[0-9a-f]{64}$/),
  repo: z.string(),
  title: z.string(),
  goal: z.string(),
  outOfScope: z.string().nullable().optional(),
  touches: z.array(z.string()).optional(),
  acceptance: z.array(roadmapPromoteAcceptanceSchema),
  planning: z.enum(["auto", "required", "skip"]).optional(),
  deliverable: z.enum(["branch", "report"]).optional(),
  checks: z.enum(["full", "quick", "off"]).nullable().optional(),
  allowAdditionalTask: z.boolean().optional(),
  idempotencyKey: z.string().optional(),
});

export const roadmapViewSaveWireRequestSchema = z.strictObject({
  id: z.string().optional(),
  boardId: z.string().optional(),
  name: z.string(),
  shared: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  spec: roadmapSavedViewSpecWireSchema,
});

const roadmapConfigColumnWireSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  role: z.enum(ROADMAP_COLUMN_ROLES),
  wipLimit: z.number().int().min(1).max(999).nullable().optional(),
  position: z.number(),
  archived: z.boolean().optional(),
});

export const roadmapConfigWireRequestSchema = z.strictObject({
  boardId: z.string().optional(),
  name: z.string().optional(),
  statusSync: z.boolean().optional(),
  agentInboxColumnId: z.string().optional(),
  columns: z.array(roadmapConfigColumnWireSchema).optional(),
  schemas: z.array(roadmapSchemaDefSchema).optional(),
  defaultDisplay: roadmapDisplayOptionsWireSchema.nullable().optional(),
  migrateToColumnId: z.string().optional(),
});

export const roadmapFilterPreviewWireRequestSchema = z.strictObject({
  prompt: z.string(),
  boardId: z.string().optional(),
});

export const roadmapImportWireRequestSchema = z.strictObject({
  markdown: z.string(),
  boardId: z.string().optional(),
  repo: z.string().nullable().optional(),
  columnId: z.string().optional(),
  schemaId: z.string().optional(),
  apply: z.boolean().optional(),
  idempotencyKey: z.string().optional(),
});

export const roadmapSplitWireRequestSchema = z.strictObject({
  repo: z.string(),
  name: z.string().optional(),
});

export const roadmapReorderProposalWireRequestSchema = z.strictObject({
  itemId: z.string().regex(/^rm-[1-9][0-9]{0,9}$/),
  version: z.number().int().positive(),
  toColumnId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  position: z.number().finite().optional(),
  tier: z.enum(ROADMAP_QUEUE_TIERS).optional(),
  approval: z.enum(ROADMAP_QUEUE_APPROVALS).optional(),
  rationale: z.string().min(1).max(500),
  apply: z.boolean().optional(),
});

export const roadmapBatchWireRequestSchema = z.strictObject({
  boardId: z.string().min(1).max(80).optional(),
  itemIds: z.array(z.string().regex(/^rm-[1-9][0-9]{0,9}$/)).min(1).max(20),
  releaseBranch: z.string().min(1).max(120).optional(),
  rationale: z.string().min(1).max(500),
  apply: z.boolean().optional(),
});

/** The engine API's request bodies (JSON, a terminal client's; never a browser form). */
export const ENGINE_REQUESTS = {
  linkRedemption: { route: "POST /login/once", schema: linkRedemptionRequestSchema },
  roadmapCreateItem: { route: "POST /engine/roadmap/items", schema: roadmapCreateWireRequestSchema },
  roadmapUpdateItem: { route: "PATCH /engine/roadmap/items/<id>", schema: roadmapUpdateWireRequestSchema },
  roadmapMoveItem: { route: "POST /engine/roadmap/items/<id>/move", schema: roadmapMoveWireRequestSchema },
  roadmapLabels: { route: "POST /engine/roadmap/items/<id>/labels", schema: roadmapLabelsWireRequestSchema },
  roadmapDeps: { route: "POST /engine/roadmap/items/<id>/deps", schema: roadmapDepsWireRequestSchema },
  roadmapComment: { route: "POST /engine/roadmap/items/<id>/comments", schema: roadmapCommentWireRequestSchema },
  roadmapLink: { route: "POST /engine/roadmap/items/<id>/link", schema: roadmapLinkWireRequestSchema },
  roadmapBulk: { route: "POST /engine/roadmap/items/bulk", schema: roadmapBulkWireRequestSchema },
  roadmapPromotePreview: { route: "POST /engine/roadmap/items/<id>/promote-preview", schema: roadmapPromotePreviewWireRequestSchema },
  roadmapPromote: { route: "POST /engine/roadmap/items/<id>/promote", schema: roadmapPromoteWireRequestSchema },
  roadmapViewSave: { route: "PUT /engine/roadmap/views", schema: roadmapViewSaveWireRequestSchema },
  roadmapConfig: { route: "PATCH /engine/roadmap/config", schema: roadmapConfigWireRequestSchema },
  roadmapFilterPreview: { route: "POST /engine/roadmap/filter-preview", schema: roadmapFilterPreviewWireRequestSchema },
  roadmapImport: { route: "POST /engine/roadmap/import", schema: roadmapImportWireRequestSchema },
  roadmapSplit: { route: "POST /engine/roadmap/split", schema: roadmapSplitWireRequestSchema },
  roadmapReorderProposal: { route: "POST /engine/roadmap/proposals/reorder", schema: roadmapReorderProposalWireRequestSchema },
  roadmapBatch: { route: "POST /engine/roadmap/batch", schema: roadmapBatchWireRequestSchema },
} as const;
/** Every refusal on these routes: one word a client can branch on. */
export const engineRefusalSchema = z.object({ error: z.string() });
/** `GET /engine/hello`: the handshake a client makes first. `contract` is the digest of every schema here
 * (engineContractDigest); a client built from another contract says so instead of misreading. `mode` is the install's
 * solo or team mode as the server derives it now (install-mode.ts; a solo screen shows no team concepts), and
 * `defaultChain` the steps a new task starts with there. Display only: every act derives the mode again. */
export const helloSchema = z.object({ version, toolroll: z.string(), contract: z.string().regex(/^[0-9a-f]{64}$/), responses: z.array(z.string()),
  mode: z.enum(["solo", "team"]), defaultChain: z.enum(["just-code", "plan-first"]) });

/** The same typed text as /whats-new, including emphasis containing code. */
const noteText: z.ZodType<NoteText> = z.array(z.union([
  z.string(), z.strictObject({ code: z.string() }), z.strictObject({ strong: z.lazy(() => noteText) }),
]));
const notes = z.array(z.strictObject({ title: noteText.nullable(), sentence: noteText }));
const updateVersion = z.string().regex(versionPattern);
export const whatsNewSchema = z.strictObject({
  versions: z.array(z.strictObject({
    version: updateVersion, date: z.iso.date(),
    actions: notes, additions: notes, improvements: notes,
  })),
  before: updateVersion.nullable(), earlier: updateVersion.nullable(), currentYear: z.number().int(),
}) satisfies z.ZodType<WhatsNew>;

export const ENGINE_RESPONSES = {
  sessionInfo: { route: "GET /agents/live/run/<id>?session=1, /engine/direct-chats/<id>?session=1", schema: sessionInfoSchema },
  liveSessionWindow: { route: "GET /agents/live/<kind>/<id>", schema: liveSessionWindowSchema },
  liveThreads: { route: "GET /agents/live/threads", schema: liveThreadsSchema },
  workRows: { route: "GET /work/rows", schema: workRowsSchema },
  stepCards: { route: "GET /t/<task>/steps", schema: stepCardsSchema },
  taskConversation: { route: "GET /t/<task>/conversation", schema: taskConversationSchema },
  approvalCard: { route: "GET /t/<task>/approval", schema: approvalCardSchema },
  resultDiff: { route: "GET /t/<task>/diff", schema: resultDiffSchema },
  resultDiffFile: { route: "GET /t/<task>/diff?run=&file=", schema: resultDiffFileSchema },
  resultDiffContext: { route: "GET /t/<task>/diff?run=&file=&from=&count=", schema: resultDiffContextSchema },
  taskResult: { route: "GET /t/<task>/result", schema: taskResultSchema },
  linkRedemption: { route: "POST /login/once", schema: linkRedemptionSchema },
  refusal: { route: "every engine route's refusal", schema: engineRefusalSchema },
  hello: { route: "GET /engine/hello", schema: helloSchema },
  whatsNew: { route: "GET /engine/whats-new", schema: whatsNewSchema },
  agents: { route: "GET /engine/agents", schema: agentsReadSchema },
  models: { route: "GET /engine/models", schema: modelsReadSchema },
  leadChat: { route: "GET /engine/chat", schema: leadChatSchema },
  automations: { route: "GET /engine/automations", schema: automationsSchema },
  projects: { route: "GET /engine/projects", schema: projectsSchema },
  termState: { route: "GET /term/state", schema: termStateSchema },
  termStarted: { route: "POST /term/start, /term/agent/sign-in, /term/agent/install", schema: termStartedSchema },
  directChatsList: { route: "GET /engine/direct-chats", schema: directChatsListSchema },
  directChatSteps: { route: "GET /engine/direct-chats/<id>/steps", schema: directChatStepsSchema },
  directChatDetail: { route: "GET /engine/direct-chats/<id>", schema: directChatDetailSchema },
  directChatStarted: { route: "POST /engine/direct-chats, /engine/direct-chats/<id>/messages", schema: directChatStartedSchema },
  directChatSecretChoices: { route: "POST /engine/direct-chats/<id>/secret-choices", schema: directChatSecretChoicesSchema },
  directChatQueueChanged: { route: "POST /engine/direct-chats/<id>/queue", schema: directChatQueueChangedSchema },
  directChatMutated: { route: "POST /engine/direct-chats/<id>/{stop,model,delete,apply-main-edits,ship-cancel,steps/<step>,turbo}", schema: directChatMutatedSchema },
  directChatShipPreview: { route: "POST /engine/direct-chats/<id>/ship-preview", schema: directChatShipPreviewSchema },
  directChatShipped: { route: "POST /engine/direct-chats/<id>/ship", schema: directChatShippedSchema },
  directChatAttached: { route: "POST /engine/direct-chats/<id>/attachments", schema: directChatAttachedSchema },
  roadmapBoard: { route: "GET /engine/roadmap", schema: roadmapBoardSchema },
  roadmapRanked: { route: "GET /engine/roadmap/ranked", schema: roadmapRankedSchema },
  roadmapReorderProposal: { route: "POST /engine/roadmap/proposals/reorder", schema: roadmapReorderProposalReadSchema },
  roadmapBatch: { route: "POST /engine/roadmap/batch", schema: roadmapBatchReadSchema },
  roadmapColumnPage: { route: "GET /engine/roadmap/column/<id>", schema: roadmapColumnPageSchema },
  roadmapItemDetail: { route: "GET /engine/roadmap/items/<id>", schema: roadmapItemDetailSchema },
  roadmapEvents: { route: "GET /engine/roadmap/events", schema: roadmapEventsSchema },
  roadmapSchema: { route: "GET /engine/roadmap/schema", schema: roadmapSchemaReadSchema },
  roadmapMutated: { route: "POST /engine/roadmap/items, PATCH /engine/roadmap/items/<id>, POST /engine/roadmap/items/<id>/{move,labels,deps,comments,link}, POST /engine/roadmap/items/bulk, PUT /engine/roadmap/views, DELETE /engine/roadmap/views/<id>, PATCH /engine/roadmap/config", schema: roadmapMutatedSchema },
  roadmapPromotePreview: { route: "POST /engine/roadmap/items/<id>/promote-preview", schema: roadmapPromotePreviewSchema },
  roadmapPromoted: { route: "POST /engine/roadmap/items/<id>/promote", schema: roadmapPromotedSchema },
  roadmapViews: { route: "GET /engine/roadmap/views", schema: roadmapViewsSchema },
  roadmapFilterPreview: { route: "POST /engine/roadmap/filter-preview", schema: roadmapFilterPreviewSchema },
  roadmapImport: { route: "POST /engine/roadmap/import", schema: roadmapImportSchema },
  roadmapSplit: { route: "POST /engine/roadmap/split", schema: roadmapSplitSchema },
  decideDeck: { route: "GET /engine/decide/deck", schema: decideDeckSchema },
  chatTray: { route: "GET /engine/chat/tray", schema: chatTraySchema },
  chatThread: { route: "GET /engine/chat/thread/<key>", schema: chatThreadSchema },
} as const;
export type EngineResponseName = keyof typeof ENGINE_RESPONSES;
export type LiveSessionWindow = z.infer<typeof liveSessionWindowSchema>;
export type ThreadFacts = z.infer<typeof threadFactsSchema>;
export type LiveThreads = z.infer<typeof liveThreadsSchema>;
export type WorkRows = z.infer<typeof workRowsSchema>;
export type StepCards = z.infer<typeof stepCardsSchema>;
export type TaskConversation = z.infer<typeof taskConversationSchema>;
export type ConversationItem = TaskConversation["items"][number];
export type StepCard = z.infer<typeof stepCardSchema>;
export type ApprovalCard = z.infer<typeof approvalCardSchema>;
export type ResultDiff = z.infer<typeof resultDiffSchema>;
export type ResultDiffFile = z.infer<typeof resultDiffFileSchema>;
export type ResultDiffContext = z.infer<typeof resultDiffContextSchema>;
export type TaskResult = z.infer<typeof taskResultSchema>;
export type LinkRedemption = z.infer<typeof linkRedemptionSchema>;
export type AgentsRead = z.infer<typeof agentsReadSchema>;
export type ModelsRead = z.infer<typeof modelsReadSchema>;
export type LeadChat = z.infer<typeof leadChatSchema>;
export type LeadChatCard = z.infer<typeof leadChatCardSchema>;
export type LeadChatLink = z.infer<typeof leadLinkSchema>;
export type TermState = z.infer<typeof termStateSchema>;
export type AutomationsRead = z.infer<typeof automationsSchema>;
export type ProjectsRead = z.infer<typeof projectsSchema>;
export type DirectChatsList = z.infer<typeof directChatsListSchema>;
export type DirectChatDetail = z.infer<typeof directChatDetailSchema>;
export type DirectChatQueue = z.infer<typeof directChatQueueSchema>;
export type DirectChatQueueChanged = z.infer<typeof directChatQueueChangedSchema>;
export type DirectChatSecretChoices = z.infer<typeof directChatSecretChoicesSchema>;
export type DirectChatStarted = z.infer<typeof directChatStartedSchema>;
export type DirectChatMutated = z.infer<typeof directChatMutatedSchema>;
export type DirectChatShipPreviewRead = z.infer<typeof directChatShipPreviewSchema>;
export type DirectChatShipped = z.infer<typeof directChatShippedSchema>;
export type DirectChatAttached = z.infer<typeof directChatAttachedSchema>;
export type RoadmapBoardWire = z.infer<typeof roadmapBoardSchema>;
export type RoadmapColumnPageWire = z.infer<typeof roadmapColumnPageSchema>;
export type RoadmapItemDetailWire = z.infer<typeof roadmapItemDetailSchema>;
export type RoadmapEventsWire = z.infer<typeof roadmapEventsSchema>;
export type RoadmapSchemaWire = z.infer<typeof roadmapSchemaReadSchema>;
export type RoadmapMutatedWire = z.infer<typeof roadmapMutatedSchema>;
export type RoadmapPromotePreviewWire = z.infer<typeof roadmapPromotePreviewSchema>;
export type RoadmapPromotedWire = z.infer<typeof roadmapPromotedSchema>;
export type RoadmapViewsWire = z.infer<typeof roadmapViewsSchema>;
export type RoadmapFilterPreviewWire = z.infer<typeof roadmapFilterPreviewSchema>;
export type RoadmapImportWire = z.infer<typeof roadmapImportSchema>;
export type RoadmapSplitWire = z.infer<typeof roadmapSplitSchema>;
export type DecideDeckWire = z.infer<typeof decideDeckSchema>;

// ---- Toolroll's own update (docs/update-experience.md section A) --------------------------------------------------

export const UPDATE_STATE_VALUES = ["idle", "available", "scheduled", "downloading", "waiting-for-idle", "restarting", "done", "failed", "rolled-back", "needs-attention", "cancelled"] as const;
/** `GET /engine/update`, `toolroll update --status --json` and SSE `update.changed`'s `status`: one payload (update-status.ts),
 * so every surface shows the same state in the same words (`primary`, `secondary`). An instance operator's. */
export const updateStatusSchema = z.strictObject({
  version,
  state: z.enum(UPDATE_STATE_VALUES),
  id: z.string().nullable(),
  kind: z.enum(["update", "rollback"]).nullable(),
  from: z.string(),
  to: z.string().nullable(),
  security: z.boolean(),
  when: z.enum(["now", "when-idle", "at"]).nullable(),
  at: iso.nullable(),
  expectedRestartSeconds: z.number().int().nonnegative(),
  carryingOver: z.number().int().nonnegative(),
  waitingOn: z.array(z.string()),
  steps: z.array(z.strictObject({ step: z.string(), label: z.string(), status: z.enum(["done", "current", "pending"]) })),
  error: z.string().nullable(),
  keptAside: z.string().nullable(),
  notesUrl: z.string().nullable(),
  rollbackTo: z.string().nullable(),
  rollbackAttemptId: z.string().nullable().optional(),
  cancellable: z.boolean(),
  canEscalateNow: z.boolean(),
  primary: z.string(),
  secondary: z.string(),
  next: z.string().nullable(),
  running: z.boolean(),
  updatedAt: iso.nullable(),
});
/** What every update act answers (POST /engine/update, /cancel, /rollback, /check): whether it was done, why not in one
 * word, the sentence a person reads, and the status right after. */
export const updateActedSchema = z.strictObject({
  version,
  ok: z.boolean(),
  error: z.enum(["method", "request", "version", "busy", "past-switch", "nothing", "launch", "password"]).nullable(),
  message: z.string(),
  status: updateStatusSchema,
});
/** `POST /engine/update`'s body: when (now, when idle, or at a local HH:MM), optionally a version, and `escalate` to turn a
 * scheduled or waiting update into Update now. A step-up: the password rides with it as on the console's form. */
export const updateRequestSchema = z.strictObject({
  when: z.enum(["now", "when-idle", "at"]).optional(),
  at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
  escalate: z.literal(true).optional(),
  password: z.string().optional(),
});
/** The SSE event an update's every change sends (`event: update.changed`), carrying the status as GET reads it. */
export const updateChangedEventSchema = z.strictObject({ event: z.literal("update.changed"), status: updateStatusSchema });
/** The update routes' schemas. Held apart from ENGINE_RESPONSES (and so from the contract digest) until the Swift and
 * Rust client models are regenerated with them (scripts/gen-client-models.mjs, the Mac and terminal update task). */
export const ENGINE_UPDATE_RESPONSES = {
  updateStatus: { route: "GET /engine/update", schema: updateStatusSchema },
  updateActed: { route: "POST /engine/update, /engine/update/cancel, /engine/update/rollback, /engine/update/check", schema: updateActedSchema },
  updateChanged: { route: "SSE update.changed", schema: updateChangedEventSchema },
} as const;
export const ENGINE_UPDATE_REQUESTS = {
  updateRequest: { route: "POST /engine/update", schema: updateRequestSchema },
} as const;
export type UpdateStatusRead = z.infer<typeof updateStatusSchema>;
export type UpdateActed = z.infer<typeof updateActedSchema>;

type EngineReport = (route: string, issues: ContractIssue[]) => void;
const toStderr: EngineReport = (route, issues) => process.stderr.write(`engine api: ${route} disagrees with its contract: ${issues.slice(0, 5).map(one => `${one.path} ${one.kind}`).join("; ")}\n`);
/** Check a response just before it is sent: a disagreement is reported (never its values), the payload sent unchanged. */
export function checkEngineResponse<T>(name: EngineResponseName, payload: T, report: EngineReport = toStderr): T {
  const { route, schema } = ENGINE_RESPONSES[name];
  const parsed = parseContract(schema as z.ZodType, payload);
  if (!parsed.ok) report(route, parsed.issues);
  return payload;
}

/** Check an update route's payload as it is sent (ENGINE_UPDATE_RESPONSES), like checkEngineResponse. */
export function checkUpdateResponse<T>(name: keyof typeof ENGINE_UPDATE_RESPONSES, payload: T, report: EngineReport = toStderr): T {
  const { route, schema } = ENGINE_UPDATE_RESPONSES[name];
  const parsed = parseContract(schema as z.ZodType, payload);
  if (!parsed.ok) report(route, parsed.issues);
  return payload;
}

export {
  SESSION_VIEW_DRIVERS,
  SESSION_VIEW_KINDS,
  SESSION_VIEW_PROMPT_KINDS,
  sessionViewDriverSchema,
  sessionViewKindSchema,
  sessionViewPendingPromptSchema,
  sessionViewSchema,
  type SessionViewDriver,
  type SessionViewKind,
  type SessionViewPendingPrompt,
  type SessionViewState,
} from "./session-view.js";

/** Every schema here as JSON Schema (draft 2020-12), by name: what a client generates its models from. */
export function engineJsonSchemas(): { responses: Record<string, unknown>; requests: Record<string, unknown> } {
  const json = (schema: z.ZodType) => { const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { target: "draft-2020-12", unrepresentable: "throw" }) as Record<string, unknown>; return rest; };
  return {
    responses: Object.fromEntries(Object.entries(ENGINE_RESPONSES).map(([name, one]) => [name, json(one.schema)])),
    requests: Object.fromEntries(Object.entries(ENGINE_REQUESTS).map(([name, one]) => [name, json(one.schema)])),
  };
}
/** The contract's digest: sha256 of its JSON Schemas with the API version, the same on both sides of the handshake. */
export function engineContractDigest(): string {
  return createHash("sha256").update(JSON.stringify({ version: ENGINE_API_VERSION, ...engineJsonSchemas() })).digest("hex");
}

export const agentDiagnosticsSchema = agentsReadSchema.extend({
  toolDiagnostics: z.array(z.object({ id: z.int().positive(), tool: z.string(), source: z.string(), error: z.string(), count: z.int().positive() })).max(10).optional(),
});
