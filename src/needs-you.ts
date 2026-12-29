import { LARGE_BRIEF, LARGE_CHANGE, reviewValue } from "./review-words.js";

/** Every reason a task, result or flow card can wait on a person, in one
 * place: the plain sentence it shows and the one action that resolves it
 * (task-status.ts reads it for every surface). A reason no person can act
 * on is not Needs you: it is a Waiting reason, worded as what it waits for.
 *
 * The words never name the machine's internals; `plainSentence` keeps a
 * recorded reason only when it is free of them. */

/** What a person is asked for. */
export type NeedKey =
  | "approval" | "card" | "answer" | "questions" | "sign-in" | "stop-unproven" | "hold" | "storage" | "launch"
  | "choose-project" | "define-task" | "fix-request" | "choose-agent" | "fix-dependency" | "add-requirement"
  | "connect-builder" | "start-builder" | "vanished" | "review-result" | "rebuild" | "replan" | "earlier-version" | "history" | "finding" | "plan-again" | "planning-stopped" | "other";
/** What the work waits for when no person can act. */
export type WaitKey = "build-stopping" | "build-finishing" | "build-checking" | "other-computer" | "card-reply" | "card-time" | "card-ci"
  | "plan-next" | "research-next" | "builders-busy" | "retry-later" | "plan-retry-later" | "getting-code" | "app-update" | "other-task" | "builder-restarting" | "release-check";

/** The action's code: the WorkAction that owns the act, or one of the acts a surface renders itself. */
/** The reason a storage hold carries before the check's own words (dispose.ts holdForStorage; dispatch.ts and
 * work-index.ts read it back). */
export const STORAGE_HOLD_PREFIX = "protected-storage — ";

type NeedActionCode =
  | "approve-scope" | "approve-card" | "answer-decision" | "inspect-decisions" | "sign-in" | "recheck-stopped" | "inspect-hold"
  | "place-task" | "write-scope" | "select-agent" | "repair-dependency" | "repair-capability" | "start-worker" | "reconcile-run"
  | "open-result" | "retry-task" | "inspect-task" | "inspect-findings" | "unhold";
export type NeedAction = { code: NeedActionCode; label: string };
/** Where "Connect a builder" and "Start the builder" lead (code `start-worker`): Settings → Computers' Connect a builder
 * (it was /start-builder, which redirects there), which shows
 * the one command to run and the open project's builder state. Every signed-in person can open it, a project-limited
 * one included (System is instance-only). Never the task's own page, which only repeats that nothing is connected. */
export const START_BUILDER_HREF = "/settings/computers?section=start";
/** Start a builder for one task: the page reports that task's own project, whatever project is open (the order the
 * retired /start-builder?task= redirect writes). */
export const startBuilderHref = (taskId: string | null): string =>
  taskId === null ? START_BUILDER_HREF : `/settings/computers?task=${encodeURIComponent(taskId)}&section=start`;
/** What starts a builder: run on the machine where the project lives, in the project's folder. */
export const START_BUILDER_COMMAND = "toolroll up";
export const REVIEW_OFFLINE = "Review worker offline. Toolroll will try to recover the review when it reconnects.";
/** `build`: the run a sentence names; `provider`: the agent that signed out; `reviewer`: the automatic review agent
 * that runs next; `task`: another task it names (an earlier version); `retry`: when Toolroll tries again, in words ("in 4 minutes"). */
export type NeedContext = { reviewOffline?: boolean | undefined; build?: number | null; provider?: string | null; reviewer?: string | null; reviewPart?: string | undefined; task?: string | null; retry?: string | null;
  /** Which attempt on its task that build was (1: the task's first): said with the build, "attempt 2 (build #5)". */
  attempt?: number | null;
  /** When waiting on a dependency edge whose work must land on main before continuing. */
  untilLanded?: boolean };

/** `useReason`: which recorded reasons say what is needed better than the default words. */
type Need = { sentence: (context: NeedContext) => string; action: NeedAction; useReason?: (reason: string) => boolean;
  /** How a kept reason reads: by default the reason alone. */
  withReason?: (reason: string) => string };
const always = (): boolean => true;

const build = (context: NeedContext): string => context.build == null ? "the last build"
  : context.attempt == null ? `build #${context.build}` : `attempt ${context.attempt} (build #${context.build})`;
const Build = (context: NeedContext): string => context.build == null ? "The last build" : `Build #${context.build}`;

export const NEEDS: Readonly<Record<NeedKey, Need>> = {
  // A link to the plan, never the approval itself: it says where it goes.
  approval: { sentence: () => "Review the plan and approve it to start.", action: { code: "approve-scope", label: "Review plan" } },
  card: { sentence: () => "This card is waiting for your approval.", action: { code: "approve-card", label: "Approve card" } },
  answer: { sentence: () => "Answer the question so the work can continue.", action: { code: "answer-decision", label: "Answer the question" }, useReason: always },
  questions: { sentence: () => "Too many questions are open. Answer one so this task can start.", action: { code: "inspect-decisions", label: "Answer questions" } },
  "sign-in": { sentence: context => `${context.provider ?? "Your agent"} needs you to sign in again. The task starts on its own after.`, action: { code: "sign-in", label: "Sign in again" }, useReason: reason => /sign(?:ed)? in|API key/i.test(reason) },
  // Toolroll proves a build stopped itself (stop-proof.ts); nobody is asked to vouch for it. Only when this computer
  // can't look, or something Toolroll didn't start is using the build's folder, is the work held: the person can close
  // what's theirs and have it look again, nothing more.
  "stop-unproven": { sentence: context => `Toolroll can't prove ${build(context)} stopped from this computer, so the work is held. Close anything of yours that is using its folder, then check again.`, action: { code: "recheck-stopped", label: "Check again" } },
  hold: { sentence: () => "A hold is keeping this task from starting. Review it to release it.", action: { code: "inspect-hold", label: "Review hold" } },
  // The storage check couldn't finish (protected-storage.ts): its own words say which program macOS may need to allow.
  storage: { sentence: () => "Toolroll couldn't finish checking other apps' data before starting. Allow it in Privacy & Security, then try again.", action: { code: "unhold", label: "Try again" }, useReason: always },
  // A launch that failed the same way again and again (launch-failures.ts): its own words say what failed and the way on.
  launch: { sentence: () => "Toolroll couldn't start this task, the same way several times in a row, so it stopped trying. Try again.", action: { code: "unhold", label: "Try again" }, useReason: always },
  "choose-project": { sentence: () => "Choose a project so it can start.", action: { code: "place-task", label: "Choose a project" } },
  "define-task": { sentence: () => "Say what the task should do so it can be planned.", action: { code: "write-scope", label: "Define the task" } },
  "fix-request": { sentence: () => "The request can't be planned as written. Edit it so the planner can start.", action: { code: "write-scope", label: "Edit the request" },
    // Its own size and limit say exactly what to shorten.
    useReason: reason => /the planner can carry at most/.test(reason) },
  "choose-agent": { sentence: () => "Choose an agent to build this.", action: { code: "select-agent", label: "Choose an agent" } },
  "fix-dependency": { sentence: () => "A required task didn’t finish.", action: { code: "repair-dependency", label: "Fix the required task" },
    useReason: reason => /didn't finish|did not finish|before it finished/i.test(reason),
    withReason: reason => reason.replace(/ Fix or remove it so this one can start\.$/, "").replace(/[.\s]*$/, ".") },
  "add-requirement": { sentence: () => "This project is missing something the task needs. Add it so a builder can start.", action: { code: "repair-capability", label: "Add the requirement" } },
  "connect-builder": { sentence: () => "No builder works on this project yet. Connect one so the task can start.", action: { code: "start-worker", label: "Connect a builder" } },
  "start-builder": { sentence: () => "The builder is offline. Start the builder.", action: { code: "start-worker", label: "Start the builder" } },
  // The same act as before (it opens the build, where Retry is): only the words are plainer.
  vanished: { sentence: context => `${Build(context)} stopped unexpectedly. Retry it.`, action: { code: "reconcile-run", label: "Open the build" } },
  "review-result": { sentence: () => "Check the result, then accept it or send it back.", action: { code: "open-result", label: "Open result" } },
  // Accepting it would not help: it was built to terms that are no longer the plan.
  rebuild: { sentence: context => `${Build(context)} was made to an earlier plan. Retry it on the current plan.`, action: { code: "retry-task", label: "Retry" } },
  // The plan was rewritten after the build and not yet approved: the yes comes first, then Build again.
  replan: { sentence: context => `The plan changed after ${build(context)}. Approve the new plan, then retry it.`, action: { code: "approve-scope", label: "Review plan" } },
  "earlier-version": { sentence: context => context.task == null ? "An earlier version of this task still needs you. Finish it first." : `An earlier version, ${context.task}, still needs you. Finish it first.`,
    action: { code: "inspect-task", label: "Open earlier version" } },
  history: { sentence: () => "Toolroll can't verify this version's history. Archive it to keep the result and clear the request.", action: { code: "inspect-task", label: "Open the task" } },
  // A finding the reviewer and the agent couldn't settle (findings.ts): only a person closes it.
  finding: { sentence: () => "The reviewer and builder couldn’t agree, so decide whether this needs a fix.", action: { code: "inspect-findings", label: "Open finding" } },
  // A plan that stopped on its checks (a planning incident): the task's own page offers Plan again first.
  "plan-again": { sentence: () => "The plan didn't pass its checks. Plan again, or edit the task.", action: { code: "inspect-task", label: "Plan again" } },
  // Planning failed again and again with no valid plan (plan-attempts-exhausted): the same way on, its own words.
  "planning-stopped": { sentence: () => "Planning stopped after repeated failures. Plan again, or edit the task.", action: { code: "inspect-task", label: "Plan again" } },
  other: { sentence: () => "Open the task to see what it needs from you.", action: { code: "inspect-task", label: "Open the task" }, useReason: always },
};

// A phone can show a held finding or a failed launch without having the act that clears it.
type LeadRoute = "native" | { mac: "native" | "page" | "waiting"; waiting: string };
const LEAD_ROUTES: Record<NeedKey, LeadRoute> = {
  approval: "native",
  card: { mac: "waiting", waiting: "Waiting for the original card to be approved." },
  answer: "native",
  questions: "native",
  "sign-in": "native",
  "stop-unproven": { mac: "page", waiting: "Waiting for confirmation that the last build stopped." },
  hold: { mac: "page", waiting: "Waiting for a hold to be released." },
  storage: { mac: "page", waiting: "Waiting for permission to check stored files." },
  launch: { mac: "page", waiting: "The task couldn’t start after several tries." },
  "choose-project": { mac: "page", waiting: "This task needs a project before it can start." },
  "define-task": { mac: "page", waiting: "Waiting for a description of what to build." },
  "fix-request": { mac: "page", waiting: "The request needs changes before planning can start." },
  "choose-agent": { mac: "native", waiting: "Waiting for a build agent to be chosen." },
  "fix-dependency": { mac: "page", waiting: "A task this one depends on didn’t finish." },
  "add-requirement": { mac: "page", waiting: "The project is missing a requirement for this build." },
  "connect-builder": { mac: "native", waiting: "Waiting for a builder to connect to this project." },
  "start-builder": { mac: "native", waiting: "The builder is offline." },
  vanished: { mac: "page", waiting: "The last build stopped unexpectedly." },
  "review-result": "native",
  rebuild: { mac: "page", waiting: "The build used an earlier plan and needs to run again." },
  replan: "native",
  "earlier-version": { mac: "page", waiting: "Waiting for an earlier version of this task to finish." },
  history: { mac: "page", waiting: "Toolroll couldn’t read this task’s history." },
  finding: { mac: "native", waiting: "Waiting for a decision on a review finding." },
  "plan-again": "native",
  "planning-stopped": "native",
  other: { mac: "waiting", waiting: "The task is waiting for a decision." },
};

export function leadNeedWords(key: NeedKey, sentence: string, phone?: { canCheckAgents: boolean }) {
  const route = LEAD_ROUTES[key];
  if (key === "sign-in" && phone) {
    return { sentence: "Waiting for the agent to sign in again.", action: phone.canCheckAgents ? "Check again" : "",
      destination: phone.canCheckAgents ? "sign-in" : "waiting" };
  }
  if (route !== "native" && (phone || route.mac === "waiting")) {
    return { sentence: route.waiting, action: "", destination: "waiting" };
  }
  const action = NEEDS[key].action;
  return { sentence, action: action.label, destination: route !== "native" && action.code === "inspect-task" ? "task-page" : action.code };
}

/** What a waiting task asks of a person, in three kinds the Tasks list groups
 * by: a choice to make, a result to accept or send back, or something in the
 * way to clear. Decide comes first. */
export type Ask = "decide" | "review" | "unblock";
export const ASKS: readonly Ask[] = ["decide", "review", "unblock"];
export const ASK_LABEL: Readonly<Record<Ask, string>> = { decide: "Decide", review: "Review", unblock: "Unblock" };
/** A waiting row's chip: the specific thing asked, never its group's own word (no "Decide" chip under Decide).
 * Null: the group heading and the row's sentence already say it, so the row wears no chip. */
export type AskChip = "Plan" | "Plan didn't pass" | "Planning stopped" | "No builder" | "Ready" | "Mismatch" | "Plan changed" | "Failed" | "Builder offline" | "Question" | "On hold" | "Blocked" | "Stopped" | "Sign in";
/** `mismatch`: the saved report doesn't match its changes; `planChanged`: the plan changed after it was built. */
export function askChipOf(read: { headline: string; need?: NeedKey | null; mismatch?: boolean; planChanged?: boolean; ask?: Ask | null }): AskChip | null {
  // A plan that stopped on its checks: its own words, never "Problem" or "Failed".
  if (read.need === "plan-again") return "Plan didn't pass";
  if (read.need === "planning-stopped") return "Planning stopped";
  if (read.headline === "Failed") return "Failed";
  if (read.planChanged === true || read.need === "rebuild" || read.need === "replan") return "Plan changed";
  if (read.mismatch === true) return "Mismatch";
  if (read.headline === "Ready" || read.need === "review-result" || read.ask === "review") return "Ready";
  if (read.need === "approval") return "Plan";
  // Two builder states, two words: none connected yet, or the one connected is offline.
  if (read.need === "connect-builder") return "No builder";
  if (read.need === "start-builder") return "Builder offline";
  if (read.need === "answer" || read.need === "questions") return "Question";
  if (read.need === "hold") return "On hold";
  if (read.need === "fix-dependency") return "Blocked";
  if (read.need === "vanished" || read.need === "stop-unproven") return "Stopped";
  if (read.need === "sign-in") return "Sign in";
  return null;
}

/** A finished build's open question while its automatic review is still pending: the person still answers it, and the
 * words say both, never the manual check. The Work list, the task summary and the task page all read this one sentence. */
export function questionWhileReviewingWords(): string {
  return "A question waits for you; the automatic review is still running.";
}

/** Why a saved result can't simply be accepted yet, in its own words (each Review row says its own reason,
 * never a boilerplate line). The facts are the ones the Tasks list and the task page both read. */
export type ResultHoldUp = { hold: string | null; planChanged: boolean; unapproved: boolean; running: boolean; unfinished: boolean;
  noCommit: boolean; question: boolean; report: boolean };
export function resultHoldUpSentence(facts: Partial<ResultHoldUp>): string {
  if (facts.hold != null && facts.hold.trim() !== "" && !hasInternalWords(facts.hold)) return `On hold: ${facts.hold.trim().replace(/[.\s]*$/, "")}. Release the hold to accept it.`;
  if (facts.hold != null) return "A hold is on this result. Release it to accept the result.";
  if (facts.planChanged) return facts.unapproved ? "The plan changed after this was built. Approve the new plan, then build it again."
    : "The plan changed after this was built. Build it again to the current plan.";
  if (facts.unapproved) return "The current plan isn't approved. Approve it, then review the result.";
  if (facts.question) return "A question is still open. Answer it, then review the result.";
  if (facts.running) return "A build is still running on this task.";
  if (facts.unfinished) return "An earlier attempt never finished. Check it, then review the result.";
  if (facts.noCommit) return facts.report ? "The report is missing or incomplete. Open it to see what was saved." : "The build saved no commit to review. Open the result to see what was kept.";
  return "Open the result to see what it needs before you can accept it.";
}

export const NEED_ASK: Readonly<Record<NeedKey, Ask>> = {
  finding: "decide", approval: "decide", card: "decide", answer: "decide", questions: "decide", "choose-project": "decide", "define-task": "decide",
  "fix-request": "decide", "choose-agent": "decide",
  "review-result": "review", rebuild: "review", replan: "decide",
  "sign-in": "unblock", "stop-unproven": "unblock", hold: "unblock", storage: "unblock", launch: "unblock", "fix-dependency": "unblock",
  "add-requirement": "unblock", "connect-builder": "unblock", "start-builder": "unblock", vanished: "unblock", "earlier-version": "unblock", history: "unblock", "plan-again": "unblock", "planning-stopped": "unblock", other: "unblock",
};

export const WAITS: Readonly<Record<WaitKey, (context: NeedContext) => string>> = {
  "build-finishing": () => "Finishing up; this clears on its own.",
  "build-checking": context => `Making sure ${build(context)} stopped. This clears on its own.`,
  "build-stopping": context => `Waiting: Toolroll is stopping ${build(context)}.`,
  "other-computer": context => `Waiting for the computer that ran ${build(context)} to confirm it stopped.`,
  "card-reply": () => "Waiting for a reply.",
  "card-time": () => "Waiting before moving on.",
  "card-ci": () => "Waiting for the pull request's checks.",
  "plan-next": () => "Waiting to plan.",
  "research-next": () => "Waiting to research.",
  "builders-busy": () => "Waiting its turn: builders are busy.",
  // With the task's own attempt count (the workbench's words): the attempt that comes next, and the one it follows.
  "retry-later": context => context.attempt != null && context.build != null
    ? `Waiting: Toolroll tries attempt ${context.attempt + 1} ${context.retry ?? "soon"}, after attempt ${context.attempt} (build #${context.build}).`
    : `Waiting: Toolroll retries ${build(context)} ${context.retry ?? "soon"}.`,
  // A planner's own backoff: the plan is tried again, never "the last build".
  "getting-code": () => "Waiting: getting the project's latest code.",
  "plan-retry-later": context => `Waiting: Toolroll tries the plan again ${context.retry ?? "soon"}.`,
  "app-update": () => "Waiting: Toolroll is updating. New work starts after it.",
  "other-task": context => context.untilLanded
    ? (context.task == null ? "Waiting for another task to land." : `Waiting for ${context.task} to land.`)
    : (context.task == null ? "Waiting for another task to finish first." : `Waiting for ${context.task} to finish first.`),
  // Self-healing: the project's builder loop stopped while the builder checks in; Toolroll restarts it, nobody is asked.
  "builder-restarting": () => "Waiting: this project's builder stopped, and Toolroll is restarting it.",
  // Plane-enforced quiet (release-quiet.ts): new builds wait while a release check runs here, then start by themselves.
  "release-check": () => "Waiting: a release check is running on this Mac.",
};

/** A review may be queued or running. Its assignment is known in both cases. */
export function reviewSentence(reviewer?: string | null, part?: string): string {
  if (part) return `Reviewing, ${part}`;
  const name = reviewValue(reviewer);
  return name ? `Assigned to ${name}.` : "Automatic review is pending.";
}

/** Words that name the machine's internals (plain-words.ts, the one table); no Needs you or Waiting sentence carries
 * them, and a recorded reason that does is replaced by the need's own words. */
export { PLAIN_WORDS, bannedWordsIn, hasInternalWords } from "./plain-words.js";
import { hasInternalWords } from "./plain-words.js";

/** The sentence for a need: its recorded reason when the need keeps one and
 * it reads plainly, otherwise the need's own words. */
export function needSentence(key: NeedKey, reason: string | null, context: NeedContext = {}): string {
  const need = NEEDS[key];
  const plain = reason?.trim() || null;
  if (need.useReason === undefined || plain === null || !need.useReason(plain) || hasInternalWords(plain)) return need.sentence(context);
  return need.withReason === undefined ? plain : need.withReason(plain);
}

/** Waits whose words need a fact (when it retries, which task it waits on): without it, a plain recorded reason that
 * already says it is kept. */
const WAITS_WITH_FACTS: Readonly<Partial<Record<WaitKey, (context: NeedContext) => boolean>>> = {
  "retry-later": context => context.retry != null, "other-task": context => context.task != null,
  // The recorded reason says whose turn it waits for: the builders, or the project's own limit.
  "builders-busy": () => false,
};
/** A builder has taken the task and its attempt isn't open yet: said in place of any wait, by every reader. */
export const STARTING = { summary: "Starting", detail: "A builder has taken it and is getting it ready." } as const;
export function waitSentence(key: WaitKey | undefined, reason: string | null, context: NeedContext = {}): string {
  const plain = reason?.trim() || null;
  if (plain === STARTING.detail) return plain;
  const known = plain !== null && !hasInternalWords(plain) ? plain : null;
  if (key !== undefined) return WAITS_WITH_FACTS[key]?.(context) === false && known !== null ? known : WAITS[key](context);
  return known ?? "Waiting for the work to continue on its own.";
}

/** A finished run Toolroll can't yet prove stopped (store.stopQuiescenceFact). Nobody is asked to confirm it:
 * `unprovable` is Toolroll's own check still to run (stop-proof.ts), which settles by itself; `unknown` is that this
 * computer can't look, or something Toolroll didn't start is in the build's folder — held, with nothing to vouch for. */
export function processNeedOf(fact: { run: number; kind: "open" | "alive" | "elsewhere" | "unprovable" | "unknown" | "settling" } | null):
  { need: "stop-unproven"; build: number } | { wait: WaitKey; build: number } | null {
  if (fact === null) return null;
  if (fact.kind === "settling") return { wait: "build-finishing", build: fact.run };
  if (fact.kind === "unprovable") return { wait: "build-checking", build: fact.run };
  if (fact.kind === "unknown") return { need: "stop-unproven", build: fact.run };
  return { wait: fact.kind === "elsewhere" ? "other-computer" : "build-stopping", build: fact.run };
}

/** The stages a code reads as (task-status.ts TaskStage). */
type CodeStage = "queued" | "planning" | "needs-you" | "waiting" | "building" | "checking" | "reviewing" | "finished" | "complete" | "failed" | "stopped";
/** Every dispatch and work-index code, as what it means for a person (docs/plans/plain-toolroll.md P1.2): a need with
 * the act that resolves it, a wait (worded as what it waits for), or a plain state. A code is exactly one of these.
 * `act` is the work-index row's own act for the code, the same act it had before this table: a need keeps its act, a
 * wait offers none. `stopped` and `failed` keep their own act too (Resume, Retry). */
export type CodeReading = { stage: CodeStage; need?: NeedKey; wait?: WaitKey; act?: NeedActionCode | "inspect-stop" | "resume-run" | "unhold" | "answer-agent" | "inspect-run" | null };
export const CODE_READING: Readonly<Record<string, CodeReading>> = {
  // Plain states: nothing is asked and nothing is waited on by name.
  queued: { stage: "queued" }, ready: { stage: "queued" }, "provider-quota": { stage: "queued" },
  running: { stage: "building" }, checking: { stage: "checking" }, "checks-running": { stage: "checking" },
  reviewing: { stage: "reviewing" }, "review-pending": { stage: "reviewing" },
  "ready-to-check": { stage: "finished", act: "open-result" }, "ready-to-review": { stage: "finished" }, "report-ready": { stage: "finished" }, "no-change": { stage: "finished" },
  "pr-opened": { stage: "finished" }, "merge-observed": { stage: "finished" }, "pr-closed": { stage: "finished" }, "agent-attested": { stage: "finished" }, "accepted-exception": { stage: "finished" },
  complete: { stage: "complete", act: "open-result" }, cancelled: { stage: "stopped", act: "inspect-task" }, paused: { stage: "stopped" },
  stopped: { stage: "stopped", act: "resume-run" },
  failed: { stage: "failed", act: "retry-task" }, "checks-failed": { stage: "failed" },
  // The same failure again and again: a need over Retry, its own act, said plainly.
  "waiting-incident": { stage: "failed", act: "retry-task" },
  // A plan that stopped on its checks: Plan again (on the task's page), never Retry.
  "plan-stopped": { stage: "needs-you", need: "plan-again", act: "inspect-task" },
  // Planning failed again and again with no valid plan: Planning stopped, Plan again.
  "planning-stopped": { stage: "needs-you", need: "planning-stopped", act: "inspect-task" },
  // Waits: Toolroll or another task moves these on; no person is asked.
  stopping: { stage: "waiting", wait: "build-stopping" },
  "build-stopping": { stage: "waiting", wait: "build-stopping" }, "other-computer": { stage: "waiting", wait: "other-computer" },
  "planning-ready": { stage: "waiting", wait: "plan-next" }, "scouting-ready": { stage: "waiting", wait: "research-next" },
  "worker-at-capacity": { stage: "waiting", wait: "builders-busy" }, "retry-scheduled": { stage: "waiting", wait: "retry-later" },
  "plan-retry": { stage: "waiting", wait: "plan-retry-later" }, "getting-code": { stage: "waiting", wait: "getting-code" },
  updating: { stage: "waiting", wait: "app-update" }, "waiting-dependency": { stage: "waiting", wait: "other-task" },
  "watch-stalled": { stage: "waiting", wait: "builder-restarting" },
  "release-check-quiet": { stage: "waiting", wait: "release-check" },
  // Needs, each over the act it has always had.
  "history-problem": { stage: "needs-you", need: "history", act: "inspect-task" },
  "earlier-active": { stage: "needs-you", need: "earlier-version", act: "inspect-task" },
  "waiting-decision": { stage: "needs-you", need: "answer", act: "answer-decision" },
  "finding-held": { stage: "needs-you", need: "finding", act: "inspect-findings" },
  "decision-queue": { stage: "needs-you", need: "questions", act: "inspect-decisions" },
  // A saved result that can't simply be accepted yet: its own reason (resultHoldUpSentence) is the sentence.
  "result-needs-attention": { stage: "needs-you", need: "other", act: "inspect-run" },
  "process-needs-attention": { stage: "needs-you", need: "stop-unproven", act: "inspect-run" },
  "vanished-run": { stage: "needs-you", need: "vanished", act: "reconcile-run" },
  held: { stage: "needs-you", need: "hold", act: "inspect-hold" },
  "storage-blocked": { stage: "needs-you", need: "storage", act: "unhold" },
  "launch-blocked": { stage: "needs-you", need: "launch", act: "unhold" },
  "terminal-dependency": { stage: "needs-you", need: "fix-dependency", act: "repair-dependency" },
  "needs-project": { stage: "needs-you", need: "choose-project", act: "place-task" },
  "needs-scope": { stage: "needs-you", need: "define-task", act: "write-scope" },
  "invalid-scope": { stage: "needs-you", need: "define-task", act: "write-scope" },
  "planner-source": { stage: "needs-you", need: "fix-request", act: "write-scope" },
  "needs-agent-profile": { stage: "needs-you", need: "choose-agent", act: "select-agent" },
  "needs-approval": { stage: "needs-you", need: "approval", act: "approve-scope" },
  "missing-requirement": { stage: "needs-you", need: "add-requirement", act: "repair-capability" },
  "project-detached": { stage: "needs-you", need: "other", act: "inspect-task" },
  "no-worker-registered": { stage: "needs-you", need: "connect-builder", act: "start-worker" },
  "no-worker-online": { stage: "needs-you", need: "start-builder", act: "start-worker" },
  "signed-out": { stage: "needs-you", need: "sign-in", act: "sign-in" },
  // The agent it runs on isn't installed: its own sentence names the install command (agent-detect.ts notInstalledWords).
  "agent-not-installed": { stage: "needs-you", need: "other", act: "inspect-task" },
  // The ACP agent it runs on has no recorded check on any free builder: its own sentence names `toolroll agents check <provider>`.
  "agent-not-checked": { stage: "needs-you", need: "other", act: "repair-capability" },
  "needs-verification": { stage: "needs-you", need: "review-result" }, "proof-refuted": { stage: "needs-you", need: "review-result" },
  "no-build-record": { stage: "needs-you", need: "review-result" }, "verification-needed": { stage: "needs-you", need: "review-result" },
  "evidence-mismatch": { stage: "needs-you", need: "review-result" }, "record-incomplete": { stage: "needs-you", need: "review-result" },
  "evidence-damaged": { stage: "needs-you", need: "review-result" },
};

/** Notification kinds that need nothing from a person: they stay in the activity log and never ping a phone. */
export const ACTIVITY_ONLY_KINDS: ReadonlySet<string> = new Set(["check-progress"]);

/** Dispatch and work-index codes that wait on a person, as their need (read from CODE_READING). */
export const CODE_NEED: Readonly<Record<string, NeedKey>> = Object.fromEntries(Object.entries(CODE_READING)
  .flatMap(([code, reading]) => reading.need === undefined ? [] : [[code, reading.need] as const]));

/** A stopped run's recorded reason code, in words (the run record, the thread, a failed task's status). */
export const RUN_REASON_WORDS: Readonly<Record<string, string>> = {
  agent: "the agent failed",
  "agent-reported": "the agent reported it could not finish",
  "environment-blocked": "something on this computer or in the project's setup stopped it",
  "no-op": "nothing changed when something should have",
  handoff: "the agent found nothing to change",
  "usage-exhausted": "the agent ran out of its plan, so its work moved to the next approved agent",
  "fallback-signed-out": "the next approved agent isn't signed in to its plan here, so it didn't run; sign it in, then retry",
  "no-handoff": "the agent stopped before handing off; its work was kept and it is being resumed",
  "moved-head": "the branch moved underneath the build",
  "moved-branch": "the branch moved underneath the build",
  timeout: "ran out of time",
  git: "a git step failed",
  "malformed-decision": "the agent's question was malformed",
  "malformed-plan": "the plan was malformed",
  fenced: "another builder took the task over",
  unapproved: "the plan was not approved",
  "scope-changed": "the plan changed after approval",
  capability: "a requirement was missing",
  setup: "the workspace preparation step failed",
  "provider-init": "the agent could not start",
  "commit-failure": "the commit failed",
  "protected-branch": "refused to touch a protected branch",
  "wrong-branch": "the checkout was on the wrong branch",
  "not-leased": "the builder lost its hold on the task",
  "no-claim": "the builder lost its hold on the task",
  "not-yours": "the builder lost its hold on the task",
  "no-run-record": "the build's record was missing",
  "missing-mailbox": "the saved notes to resume from could not be read",
  "unreadable-mailbox": "the saved notes to resume from could not be read",
  "revision-brief": "the revision brief could not be read",
  "repaired-park": "resumed from a parked question",
  stopped: "stopped by a person",
  acceptance: "the result didn't meet its approved requirements",
  evidence: "its saved files could not be kept",
  interrupted: "the attempt was interrupted",
  orphaned: "the attempt lost its builder",
  "retryable-infra": "a temporary problem on the machine stopped it",
  "agent-error": "the agent stopped with an error",
  unknown: "the attempt stopped unexpectedly",
  "spawn-failed": "the agent process could not start",
  "provider-protocol": "the agent's reply could not be read",
  "tool-denied": "the agent's own settings blocked a tool it needed",
  "auth-refused": "the agent refused the sign-in for this task",
  "auth-expired": "the agent's sign-in expired",
  "budget-unenforceable": "its spending limit could not be enforced",
  "stale-source": "the request changed while the plan was being made",
  "waiting-for-parent": "waiting for a parent task to land on main",
  "stale-approval": "the approval no longer matched the plan",
  "source-invalid": "the plan's source could not be recorded",
  "external-closed": "the linked issue was closed while it was being built",
  "repair-admission": "the repair could not start",
  "reviewer-error": "the review failed",
  "reviewer-too-large": LARGE_CHANGE,
  "reviewer-brief-too-large": LARGE_BRIEF,
  "malformed-report": "the research report was malformed",
  "attempts-exhausted": "it failed too many times in a row",
  "plan-revised": "the plan changed, so a fresh attempt took over",
  "plan-drafted": "the plan was written",
};

/** A run's recorded reason in words. A recorded code is never shown as it is
 * stored: one with no words of its own reads as an unexpected stop; a reason
 * already written as words (it has a space) is said as written. */
export function runReasonWords(reason: string): string {
  const known = RUN_REASON_WORDS[reason];
  if (known !== undefined) return known;
  if (reason.startsWith("decision:")) return "the agent asked a question";
  return /\s/.test(reason.trim()) ? reason.trim() : "the attempt stopped unexpectedly";
}

/** The latest finished build attempt among a task's runs (any order), whatever its outcome: planning and reviewing
 * are not attempts, and an older failure never stands in for a newer attempt. */
export function latestFinishedAttempt<T extends { id: number; role: string; finishedAt: string | null; outcome?: string | null }>(runs: readonly T[]): T | null {
  let latest: T | null = null;
  // Ended means a finish time or an outcome: a reconcile can mark a run failed without stamping finished_at.
  for (const run of runs) if ((run.finishedAt !== null || (run.outcome ?? null) !== null) && run.role !== "planner" && run.role !== "reviewer" && (latest === null || run.id > latest.id)) latest = run;
  return latest;
}

export const NO_REASON_RECORDED = "No reason was recorded for this attempt.";
export const INTERNAL_ERROR = "The attempt stopped with an internal error.";
/** About as long as one plain line reads. */
const REASON_LINE_LIMIT = 140;

/** A recorded reason that is machine output, not words: a stack trace, a file path or "Error:" text. Its detail
 * belongs behind a link, never in the line itself. */
export function isInternalErrorReason(reason: string | null | undefined): boolean {
  const text = reason?.trim() ?? "";
  if (text === "" || RUN_REASON_WORDS[text] !== undefined) return false;
  return /\b[A-Za-z]*(?:Error|Exception):/.test(text) // Error:, TypeError:, SomeException:
    || /^\s*at\s+\S+/m.test(text) && /\n/.test(text) // a stack frame below the first line
    // An absolute path of two or more segments (/Users/…, ~/x/y): plain sentences may name a project file (src/ledger.ts).
    || /(?:^|[\s(“"'])~?\/(?:[\w.@-]+\/)+[\w.@-]+/.test(text)
    || /[A-Za-z]:\\/.test(text) // C:\…
    || /\.[cm]?[jt]sx?:\d+/.test(text); // ledger.ts:14
}

/** A failed attempt in one plain line: its recorded reason in words (first line only, about 140 characters at most),
 * that it stopped with an internal error when the reason is machine output, or that none was recorded. */
export function failedAttemptSentence(reason: string | null | undefined): string {
  const code = reason?.trim() ?? "";
  if (code === "") return NO_REASON_RECORDED;
  if (isInternalErrorReason(code)) return INTERNAL_ERROR;
  const words = runReasonWords(code.split(/\r?\n/, 1)[0]!.trim()).replace(/\s+/g, " ").replace(/[.\s]+$/, "");
  const line = words.length <= REASON_LINE_LIMIT ? words
    : `${words.slice(0, REASON_LINE_LIMIT - 1).replace(/\s+\S*$/, "").replace(/[,;:\s]+$/, "")}…`;
  return `${line.charAt(0).toUpperCase()}${line.slice(1)}${line.endsWith("…") ? "" : "."}`;
}

/** What to change before the next attempt, by a stopped run's recorded reason: one plain suggestion, the note Retry
 * starts with. A reason with no suggestion of its own gets the general one. */
const STOP_SUGGESTIONS: Readonly<Record<string, string>> = {
  acceptance: "Before handing off, check each approved requirement against the changes.",
  timeout: "Split the work into smaller steps, or name the one part to finish first.",
  "no-op": "Say exactly which files or behaviour should change.",
  agent: "Say what to do differently this time, or name the part to try first.",
  "agent-reported": "Answer what the agent said it was missing, or narrow the task.",
  "environment-blocked": "Fix what the agent reported, then retry.",
  "provider-init": "Check the agent is signed in and installed, then retry.",
  "spawn-failed": "Check the agent is signed in and installed, then retry.",
  "auth-expired": "Sign the agent in again, then retry.",
  "provider-protocol": "Retry as it is; if it stops the same way, try another agent.",
  "tool-denied": "Allow the blocked tool in the agent's settings, or give the task to another agent, then retry.",
  setup: "Fix the project's setup step, then retry.",
  git: "Make sure the project's branch is clean and reachable, then retry.",
  "commit-failure": "Make sure the project's commit hooks pass, then retry.",
  "moved-head": "Retry: the next attempt starts from where the branch is now.",
  "moved-branch": "Retry: the next attempt starts from where the branch is now.",
  "retryable-infra": "Retry as it is.",
  "agent-error": "Read what the agent said, change what it needs, then retry.",
  interrupted: "Retry as it is.",
  orphaned: "Retry as it is.",
  capability: "Add what the project is missing, then retry.",
  "attempts-exhausted": "Say what to do differently this time, or narrow the task.",
};
export const GENERAL_SUGGESTION = "Say what to do differently this time.";

export function stopSuggestionOf(reason: string | null | undefined): string {
  const code = reason?.trim() ?? "";
  return STOP_SUGGESTIONS[code] ?? GENERAL_SUGGESTION;
}

const OFFLINE_REGISTRY_SIGNAL = /\b(?:ENOTFOUND|EAI_AGAIN|ERR_PNPM_FETCH|registry\.npmjs\.org|registry\.yarnpkg\.com|pypi\.org|crates\.io|proxy\.golang\.org|rubygems\.org)\b|offline store|registry (?:lookup|could not be reached|unreachable)|could(?:n't| not) resolve/i;

/** When a sandboxed Codex build stops because its offline shell tried to reach a package registry, give the real
 * remedy (a project worktree setup command) instead of a generic retry prompt. */
export function codexOfflineDependencySuggestion(options: { provider: string | null | undefined; agentSaid: readonly string[] | null | undefined; hasSetup: boolean }): string | null {
  if (options.provider !== "codex" || !options.agentSaid || options.agentSaid.length === 0) return null;
  if (!OFFLINE_REGISTRY_SIGNAL.test(options.agentSaid.join("\n"))) return null;
  if (process.platform !== "win32") return "Codex couldn’t reach the package registry. Check the connection and retry.";
  return options.hasSetup
    ? "Codex runs commands offline in its sandbox. Check that the project's worktree setup command installs every dependency needed before the agent starts, then retry."
    : "Codex runs commands offline in its sandbox, so packages can't install during a build. Set a project worktree setup command (Settings → Project or toolroll setup set) to install dependencies before the agent starts, then retry.";
}

/** A signed requirement in the middle of a sentence: its first letter lowered unless it starts a name or an acronym. */
function inSentence(statement: string): string {
  const plain = statement.trim().replace(/[.\s]+$/, "");
  return /^[A-Z][a-z]/.test(plain) ? `${plain.charAt(0).toLowerCase()}${plain.slice(1)}` : plain;
}

/** The suggestion for a requirement the result missed: make sure of it before handing off. */
export function missedRequirementSuggestion(statement: string): string {
  return `Before handing off, make sure ${inSentence(statement)}.`;
}

/** The suggestion for a check that failed on the result: make it pass, starting with the line it ended on. */
export function failingCheckSuggestion(line: string): string {
  return `Make the check pass. It ended on: ${line.replace(/[.\s]+$/, "")}.`;
}

/** What a failed attempt missed, in plain words: what failed (the missed requirement, the failing check's line or the
 * stop reason), the evidence line behind it, and one suggestion of what to change (Retry's note starts with it). */
export type FailureExplanation = {
  kind: "requirement" | "check" | "reason";
  /** A recognised run reason code behind a "reason" explanation (only "tool-denied" today), so a page can tell kinds apart
   * without its words. Never the stored reason's own text: that can hold an internal error with local paths. */
  reason?: string;
  line: string;
  evidence: string | null;
  suggestion: string;
  link: { label: string; href: string } | null;
};

/** The line for a missed requirement: “Missed: <statement>”, cut to one line. */
export function missedRequirementLine(statement: string): string {
  const plain = statement.trim().replace(/\s+/g, " ").replace(/[.\s]+$/, "");
  const cut = plain.length <= REASON_LINE_LIMIT - 10 ? plain : `${plain.slice(0, REASON_LINE_LIMIT - 11).replace(/\s+\S*$/, "")}…`;
  return `Missed a requirement: ${cut}${cut.endsWith("…") ? "" : "."}`;
}

/** The longest note Retry's field takes. */
export const RETRY_NOTE_LIMIT = 500;

/** Retry's note, prefilled with the suggestion: cut to what the field takes, at a word, so the form always posts. */
export function retryNoteOf(suggestion: string): string {
  const plain = suggestion.trim();
  if (plain.length <= RETRY_NOTE_LIMIT) return plain;
  return `${plain.slice(0, RETRY_NOTE_LIMIT - 1).replace(/\s+\S*$/, "").replace(/[,;:\s]+$/, "")}…`;
}

/** A task's run in the words every surface uses: "attempt 3 (build #4)" for a build (its builds counted oldest first,
 * a scout and a repair among them, as the Steps tab's Build card counts them), "build #7" for any other run. */
export function runWords(runs: readonly { id: number; role: string }[], id: number): string {
  const builds = runs.filter(one => one.role === "builder" || one.role === "scout" || one.role === "repair").map(one => one.id).sort((a, b) => a - b);
  const at = builds.indexOf(id);
  return at < 0 ? `build #${id}` : `attempt ${at + 1} (build #${id})`;
}
