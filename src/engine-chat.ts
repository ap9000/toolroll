import { newTaskSent } from "./lead-sent.js";
import { workflowCardData } from "./workflow-card-data.js";
import { personSetup } from "./task-setup.js";
import { workflowOperation } from "./chat-actions.js";
import { setupSnapshot } from "./contracts/task-setup.js";
/**
 * The engine API's Lead chat read (`GET /engine/chat`, contracts/engine-api.ts): the same central Lead conversation
 * `/chat` renders, projected as structured plain text, validated `ChatCard` blocks, and confirmable proposals — never
 * raw HTML. Every internal task link is parsed from Toolroll's own fixed routes so a terminal client can jump its Peek
 * inspector straight to that task and tab without ever guessing from model prose.
 */
import { approvalSummaryOf } from "./approval-summary.js";
import { publicChatText } from "./chat-display.js";
import type { Scope } from "./scope.js";
import { projectName } from "./project.js";
import { displayLeadMessages, proposalsFor } from "./lead-display.js";
import { CHAT_ACTIONS, sharedActionNeedsReview, sharedActionPayload, sharedActionReviewPath } from "./chat-actions.js";
import { cardPlainText } from "./card-render.js";
import { cardInReach, publicCard, cardOfProposal, cardPlainOf, cardsFirst, isCardProposal } from "./chat-card.js";
import { CHAT_CONTROLS, chatControlHref, isChatControl } from "./chat-controls.js";
import { CHAT_TASK_ACTIONS, isChatTaskAction } from "./chat-task-actions.js";
import { isCheckLevel } from "./check-levels.js";
import { ENGINE_API_VERSION, type LeadChat, type LeadChatCard, type LeadChatLink } from "./contracts/engine-api.js";
import { closedQuestionReason } from "./decision.js";
import { FLOW_HREF } from "./flow-engine.js";
import { shownWork, WAITING_FOR_ANSWER } from "./lead-work.js";
import { LEAD_STOPPED_NOTICE } from "./lead-failure-copy.js";
import { WILL_BE_READ_NEXT } from "./lead-join.js";
import { PROPOSAL_WAIT_REASON } from "./lead-doors.js";
import type { LeadQueueRow } from "./lead-queue.js";
import { parseFeedbackImage } from "./result-review.js";
import { shapeReply } from "./reply-shape.js";
import { taskHref } from "./server/http.js";
import type { Decision, LeadAsk, LeadMessage, LeadProposal, LeadTurn } from "./store.js";

const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Parse a fixed internal Toolroll path into a task + preferred detail tab for the terminal Peek inspector. */
export function parseLeadLink(label: string, href: string): LeadChatLink {
  const clean = href.split("#")[0] ?? href;
  const [pathname = "", query = ""] = clean.split("?");
  const params = new URLSearchParams(query);
  // `/t/<id>`, `/t/<id>/steps`, `/t/<id>/diff`, `/t/<id>/evidence`
  if (pathname.startsWith("/t/")) {
    const parts = pathname.slice(3).split("/").filter(Boolean);
    const id = parts[0] ? decodeSafe(parts[0]) : null;
    if (id !== null && TASK_ID_RE.test(id)) {
      const sub = parts[1] ?? null;
      const tab = sub === "diff" ? "diff" : sub === "steps" ? "steps" : null;
      return { label, href, task: id, tab };
    }
  }
  // `/chat?task=<id>[&result=<run>]`
  if (pathname === "/chat") {
    const id = params.get("task");
    if (id !== null && TASK_ID_RE.test(id)) {
      const tab = params.has("result") ? "diff" : null;
      return { label, href, task: id, tab };
    }
  }
  return { label, href, task: null, tab: null };
}

function decodeSafe(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

const sentence = (words: string): string => (words === "" ? "" : words.charAt(0).toUpperCase() + words.slice(1));

function proposalLinesOf(
  proposal: LeadProposal,
  decision: Decision | null,
): { label: string; action: string; lines: string[]; irreversible: boolean } {
  const payload = proposal.payload;
  const text = (key: string): string => (typeof payload[key] === "string" ? (payload[key] as string) : "");
  const task = text("task");
  const project = projectName(text("repo"));
  const lines: string[] = [];
  const push = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed !== "") lines.push(trimmed);
  };
  const fact = (key: string, value: string): void => {
    const trimmed = value.trim();
    if (trimmed !== "") lines.push(`${key}: ${trimmed}`);
  };
  const presentations: Record<LeadProposal["kind"], { label: string; action: string }> = {
    task: { label: payload["report"] === true ? "Scout investigation" : "New task", action: "File task" },
    next: { label: "Queue priority", action: "Move to front" },
    reserve: { label: "Worker assignment", action: payload["worker"] === null ? "Release" : "Reserve" },
    hold: { label: "Pause work", action: "Hold" },
    unhold: { label: "Resume work", action: "Release hold" },
    steer: { label: "Guidance for the agent", action: "Add guidance" },
    scope: { label: "Plan change", action: "Save plan" },
    answer: { label: "Decision answer", action: "Confirm answer" },
    cancel: { label: "Cancel task", action: "Open task" },
    repair: {
      label: "Task is waiting",
      action: text("operation") === "retry" ? "Try again" : text("operation") === "replace" ? "Wait for another task" : "Continue without it",
    },
    agents: { label: "Agents change", action: "Change agents" },
    review: { label: text("operation") === "revise" ? "Changes to make" : "Note for later", action: text("operation") === "revise" ? "Send back" : "Save for later" },
    control: { label: "Open control", action: "Open" },
    action: { label: text("title") || "Review action", action: sharedActionPayload(payload) ? sentence(CHAT_ACTIONS[sharedActionPayload(payload)!.operation].label) : "Unavailable" },
    task_action: {
      label: payload["operation"] === "stop" ? "Stop task?" : payload["operation"] === "resume" ? "Resume task?" : "Task update",
      action: isChatTaskAction(payload["operation"]) ? sentence(CHAT_TASK_ACTIONS[payload["operation"]].label) : "Unavailable",
    },
  };
  const presentation = presentations[proposal.kind];
  let irreversible = false;

  if (proposal.kind === "task") {
    push(text("title"));
    push(text("goal"));
    fact("project", project);
    fact("deliverable", payload["report"] === true ? "report only" : "branch");
    const checks = payload["checks"];
    if (isCheckLevel(checks)) {
      fact("checks", { quick: "Quick checks", full: "Full checks", off: "Off — built, not checked" }[checks]);
    }
    fact("out of scope", text("not"));
    if (Array.isArray(payload["touches"]) && payload["touches"].length > 0) {
      fact("may touch", (payload["touches"] as unknown[]).map(String).join(", "));
    }
  } else if (proposal.kind === "action") {
    const action = sharedActionPayload(payload);
    if (action === null) push("This action is unavailable.");
    else if (action.operation === "task_start") {
      push(action.title);
      fact("project", action.repo.split(/[\\/]/).filter(Boolean).at(-1) ?? action.repo);
    } else if (action.operation === "sweep_file" && action.state.setup) {
      const setup = action.state.setup as {reason?:unknown};
      if (typeof setup.reason==="string") push(publicChatText(setup.reason,160));
      push("Review the tasks and approval terms.");
    } else if (!sharedActionNeedsReview(action)) {
      for (const term of action.terms) push(term);
    } else {
      push("Full terms and confirmation are shown on the review screen.");
    }
  } else if (proposal.kind === "task_action") {
    const op = payload["operation"];
    push(text("taskTitle") || task);
    if (op === "stop" || op === "resume") push(`${task} · Run #${String(payload["run"] ?? "?")}`);
    push(isChatTaskAction(op) ? CHAT_TASK_ACTIONS[op].detail : "Action unavailable.");
    push(text("dependencyTitle"));
  } else if (proposal.kind === "control") {
    const control = payload["control"];
    push(isChatControl(control) ? CHAT_CONTROLS[control].label : "Control unavailable");
    push(text("taskTitle"));
  } else if (proposal.kind === "review") {
    push(text("taskTitle") || task);
    const snapshot = payload["snapshot"] as import("./chat-review.js").ReviewSnapshot | undefined;
    const ids = Array.isArray(payload["notes"]) ? (payload["notes"] as number[]) : [];
    const selected = snapshot?.notes.filter(one => ids.includes(one.id)) ?? [];
    const notes = [
      ...selected,
      ...(text("note") === ""
        ? []
        : [{ note: text("note"), path: text("path") || null, line: typeof payload["line"] === "number" ? payload["line"] : null, image: parseFeedbackImage(payload["image"]) || null }]),
    ];
    for (const one of notes) {
      const where = one.path === null ? "" : `${one.path}${one.line === null ? "" : `:${one.line}`} — `;
      push(`${where}${one.note}`);
    }
    push(text("operation") === "revise" ? (payload["approveNow"] === true ? "Builds again on the same terms with these notes." : "Updates this task. Your approval settings apply.") : "No work starts.");
  } else if (proposal.kind === "next") {
    push(`Move ${task} to the front`);
    fact("position", `${String(payload["position"] ?? "?")} of ${String(payload["of"] ?? "?")}`);
    fact("project", project);
  } else if (proposal.kind === "reserve") {
    push(`${payload["worker"] === null ? "Release" : "Reserve"} ${task}`);
    fact("destination", payload["worker"] === null ? "shared queue" : text("worker"));
    fact("project", project);
  } else if (proposal.kind === "hold") {
    push(`Hold ${task}`);
    push(text("reason"));
    fact("project", project);
  } else if (proposal.kind === "unhold") {
    push(`Release ${task} from its hold`);
    fact("project", project);
  } else if (proposal.kind === "steer") {
    const title = text("taskTitle") || task;
    const mode = payload["mode"];
    if (mode === "pause") push(`Pause ${title}`);
    else if (mode === "resume") push(`Resume ${title}`);
    else if (mode === "pause-and-steer") {
      push(`Pause ${title} and send a note`);
      push(text("note"));
    } else {
      push(`Guidance for ${title}`);
      push(text("note"));
      if (text("why")) push(`Why: ${text("why")}`);
    }
    fact("project", project);
  } else if (proposal.kind === "agents") {
    const title = text("taskTitle") || task;
    const role = text("role");
    const clear = payload["clear"] === true;
    const agentWords = text("provider") === "" ? "" : `${text("provider")} · ${text("model")}`;
    push(role === "" ? `Change agents for ${title}` : clear ? `Clear the ${role} choice for ${title}` : `Run ${title}'s ${role} on ${agentWords}`);
    if (text("size")) push(`Size · ${text("size")}${payload["risky"] === true ? ", risky" : ""}`);
    if (text("approval") === "approved") push("Approve the task again after this change.");
    push(text("why"));
    fact("agents now", text("before"));
    fact("project", project);
  } else if (proposal.kind === "scope") {
    push(`Rewrite ${task}`);
    push(text("goal"));
    fact("out of scope", text("not"));
    if (Array.isArray(payload["touches"]) && payload["touches"].length > 0) {
      fact("may touch", (payload["touches"] as unknown[]).map(String).join(", "));
    }
    fact("project", project);
  } else if (proposal.kind === "repair") {
    const op = text("operation");
    const title = text("taskTitle") || task;
    const blocker = text("blockerTitle") || text("blocker");
    const replacement = text("replacementTitle") || text("replacement");
    if (op === "retry") push(`Try ${blocker} again`);
    else if (op === "replace") push(`Have ${title} wait for ${replacement} instead`);
    else push(`Let ${title} continue without ${blocker}`);
    fact("project", project);
  } else if (proposal.kind === "answer") {
    irreversible = payload["reversible"] === false;
    const decisionId = typeof payload["decision"] === "number" ? payload["decision"] : 0;
    push(`Answer decision #${decisionId} on ${task}`);
    if (decision !== null) {
      push(decision.question);
      const pick = text("option");
      for (const opt of decision.options) {
        const tags = [
          opt.reversible ? "" : "irreversible",
          opt.id === decision.recommendation ? "builder recommends" : "",
          opt.id === pick ? "proposed" : "",
        ].filter(Boolean);
        push(`• ${opt.label}${tags.length === 0 ? "" : ` (${tags.join(", ")})`} — ${opt.consequence}`);
      }
    } else {
      push("The decision is gone.");
    }
    fact("proposed answer", text("optionLabel"));
    push(text("rationale"));
  } else {
    push(`Cancel ${task}`);
    push(text("reason"));
    fact("project", project);
  }

  return { label: presentation.label, action: presentation.action, lines, irreversible };
}

/** Optional phone layout only. The original lines, approval terms and action bindings stay intact. */
export type PhoneCardDisplay = { title: string; context?: string; lines: string[]; stop?: true };

export function phoneCardDisplay(proposal: LeadProposal, card: LeadChatCard, preview: {
  title: string | undefined; scope: Scope | undefined; checksOff: boolean; result: string | undefined;
}): PhoneCardDisplay | undefined {
  const { title: taskTitle, scope, checksOff, result } = preview;
  const payload = proposal.payload;
  const text = (key: string) => typeof payload[key] === "string" ? payload[key].trim() : "";
  const clean = (value: string) => publicChatText(value, Number.MAX_SAFE_INTEGER);
  const title = taskTitle || text("taskTitle") || "This task";
  const project = sentence(projectName(text("repo")));
  const inProject = (label: string) => project ? label + " in " + project : label;
  const scopeLines = (paths?: unknown) => {
    const lines = text("not") ? ["Out of scope · " + text("not")] : [];
    const files = [payload["touches"], paths].flatMap(list => Array.isArray(list) ? list.map(String) : []);
    if (files.length) lines.push("May touch " + [...new Set(files)].join(", "));
    return lines;
  };
  if (proposal.kind === "task") {
    const intent = payload["handoffIntent"] as { mode?: unknown; boundaries?: { ownsPaths?: unknown } } | undefined;
    const report = payload["report"] === true || intent?.mode === "investigate";
    const context = inProject(report ? "New investigation" : "New task") + (report ? " · Report only" : " · Branch");
    const lines = [text("goal")].filter(goal => goal && goal !== text("title"));
    const checks = payload["checks"];
    if (isCheckLevel(checks)) lines.push({ quick: "Quick checks", full: "Full checks", off: "Checks off — built, not checked" }[checks]);
    lines.push(...scopeLines(intent?.boundaries?.ownsPaths));
    for (const key of ["builderAgent", "reviewerAgent"]) {
      const agent = payload[key] as { provider?: unknown; model?: unknown } | undefined;
      if (typeof agent?.provider === "string" && typeof agent.model === "string")
        lines.push((key === "builderAgent" ? "Builder" : "Reviewer") + " · " + clean(agent.provider + " " + agent.model));
    }
    return { context, title: text("title") || card.label, lines };
  }
  if (proposal.kind === "task_action" && isChatTaskAction(payload["operation"])) {
    const op = payload["operation"];
    return { context: card.label, title, lines: [CHAT_TASK_ACTIONS[op].detail, text("dependencyTitle")].filter(Boolean),
      ...(op === "stop" || op === "stop_waiting" ? { stop: true } : {}) };
  }
  if (taskTitle || text("taskTitle")) {
    const context = inProject(card.label);
    switch (proposal.kind) {
      case "next": return { context, title, lines: [`Currently ${payload["position"] ?? "?"} of ${payload["of"] ?? "?"}`] };
      case "reserve": return { context, title, lines: [payload["worker"] === null ? "Return to the shared queue" : "Reserve for " + text("worker")] };
      case "hold": case "unhold": case "cancel": return { context, title, lines: [text("reason")].filter(Boolean) };
      case "scope": return { context, title, lines: [text("goal"), ...scopeLines()].filter(Boolean) };
      case "steer": {
        const mode = payload["mode"];
        const label = mode === "pause" ? "Pause work" : mode === "resume" ? "Resume work" : mode === "pause-and-steer" ? "Pause and send a note" : card.label;
        return { context: inProject(label), title, lines: [text("note")].filter(Boolean) };
      }
      case "review": return { context, title, lines: card.lines.slice(1) };
      case "answer": return card.label === "Decision answer" ? { context, title, lines: card.lines.slice(1) } : undefined;
      case "agents": {
        const role = text("role"), now = text("before");
        const change = payload["clear"] === true ? `Clear the ${role} choice` : [role, text("provider"), text("model")].filter(Boolean).join(" · ");
        const size = text("size") && `Size · ${text("size")}${payload["risky"] === true ? ", risky" : ""}`;
        const approval = text("approval") === "approved" ? "Approve the task again after this change." : "";
        return { context, title, lines: [change, size, text("why"), now && "Current agents · " + now, approval].filter(Boolean) };
      }
      case "repair": {
        const blocker = text("blockerTitle") || text("blocker");
        const replacement = text("replacementTitle") || text("replacement");
        const op = text("operation");
        const detail = op === "retry" ? "Try " + blocker + " again" : op === "replace" ? "Wait for " + replacement + " instead" : "Continue without " + blocker;
        return { context, title, lines: [detail] };
      }
      case "action": case "control": case "task_action": break;
    }
  }
  if (proposal.kind !== "action") return undefined;
  const action = sharedActionPayload(payload);
  if (!action) return undefined;
  const context = CHAT_ACTIONS[action.operation].label;
  if (action.operation === "task_start") return { title: action.title, lines: [] };
  if (action.operation === "sweep_file" && card.setup) return { title: card.label, lines: [card.setup.reason] };
  if (action.operation === "task_archive") return { context, title: taskTitle ?? card.label, lines: card.lines, stop: true };
  if (action.operation === "task_resume") return { context, title: taskTitle ?? card.label, lines: ["Resume saved work. Other holds and approval requirements still apply."] };
  if (action.operation === "scope_approve") {
    const lines: string[] = [];
    if (scope) {
      const summary = approvalSummaryOf(scope);
      for (const row of [...summary.decisions, ...summary.differs]) {
        if (row.label === "Goal" && row.words === taskTitle) continue;
        if (row.label === "Done when" && !scope.acceptance.length) continue;
        lines.push((row.label === "Goal" ? "" : row.label + " · ") + row.words, ...row.lines ?? []);
      }
      lines.push(...summary.warnings.map(one => one.words));
      if (checksOff) lines.push("Checks off — built, not checked");
    }
    return { context, title: taskTitle ?? card.label, lines: lines.map(clean) };
  }
  if (action.operation === "result_accept" && taskTitle) {
    const lines = action.terms.map(clean);
    if (result && result !== taskTitle) lines.unshift(result);
    return { context, title: taskTitle, lines };
  }
  // Protected terms can include private content. Never forward them as a preview.
  if (sharedActionNeedsReview(action)) return { title: card.label, lines: [] };
  return undefined;
}

export const APP_CARD_BYTES = 24 * 1024;

/** The parsed card belongs to this read. Remove whole trailing records, preserving each block's prefix and count. */
function fitInformationCard(view: LeadChatCard): LeadChatCard {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let size = bytes(view);
  if (size <= APP_CARD_BYTES) return view;
  // Prefer the original records to a second copy for text clients when space is tight.
  if (view.card?.activity && view.lines.length) {
    view.lines = [];
    size = bytes(view);
    if (size <= APP_CARD_BYTES) return view;
  }
  const blocks = view.card?.blocks ?? [];
  for (const block of [...blocks].reverse()) {
    if (block.kind !== "table" && block.kind !== "notes") continue;
    const rows = block.kind === "table" ? block.rows : block.items;
    const minimum = block.kind === "notes" ? 1 : 0;
    while (rows.length > minimum && size > APP_CARD_BYTES && block.more < Number.MAX_SAFE_INTEGER) {
      size -= bytes(rows.pop()) + (rows.length ? 1 : 0);
      size += String(block.more + 1).length - String(block.more).length;
      block.more++;
    }
    if (size <= APP_CARD_BYTES) return view;
  }
  return { ...view, card: null, lines: ["This view is too long. Ask the Lead for a smaller view."], links: [] };
}

export function projectLeadCard(proposal: LeadProposal, inert: boolean, decision: Decision | null): LeadChatCard {
  const payload = proposal.payload;
  const text = (key: string): string => (typeof payload[key] === "string" ? (payload[key] as string) : "");
  const task = text("task");

  if (proposal.kind === "answer" && decision?.supersededReason != null) {
    return {
      id: proposal.id,
      kind: proposal.kind,
      label: "Question closed",
      state: proposal.state as LeadChatCard["state"],
      data: false,
      lines: [decision.question, closedQuestionReason(decision.supersededReason)],
      card: null,
      said: null,
      note: null,
      primary: null,
      dismissable: false,
      links: [],
    };
  }

  if (isCardProposal(proposal)) {
    const saved = cardOfProposal(proposal);
    const shown = saved && publicCard(saved, proposal.id);
    const links = shown?.buttons.map(one => parseLeadLink(one.label, one.path)) ?? [];
    return fitInformationCard({
      id: proposal.id,
      kind: proposal.kind,
      label: shown?.title ?? "Card",
      state: "pending",
      data: true,
      lines: shown === null ? [cardPlainOf(proposal)] : shown.activity ? cardPlainText(shown).split("\n") : [],
      card: shown,
      said: null,
      note: null,
      primary: null,
      dismissable: false,
      links,
    });
  }

  if (proposal.kind === "control") {
    const control = payload["control"];
    if (isChatControl(control) && proposal.state === "pending") {
      const title = text("taskTitle");
      const label = CHAT_CONTROLS[control].label;
      const href = chatControlHref(control, task, payload["run"], payload["project"]);
      const parsed = parseLeadLink(label, href);
      return {
        id: proposal.id,
        kind: proposal.kind,
        label: proposal.taskNeedTitle || title || label,
        ...(proposal.taskHeadline ? { taskHeadline: proposal.taskHeadline, taskCurrent: proposal.taskCurrent } : {}),
        ...(proposal.taskNeed ? { taskNeed: proposal.taskNeed } : {}),
        state: "pending",
        data: false,
        lines: [],
        card: null,
        said: null,
        note: null,
        primary: { kind: "link", label, href, task: parsed.task, tab: parsed.tab },
        dismissable: false,
        links: [parsed],
      };
    }
  }

  const { label, action, lines, irreversible } = proposalLinesOf(proposal, decision);
  const outcome = proposal.outcome as { said?: unknown; taskId?: unknown; href?: unknown } | null;
  const said = outcome !== null && typeof outcome.said === "string" ? outcome.said : null;
  const filedTask = outcome !== null && typeof outcome.taskId === "string" ? outcome.taskId : null;
  const flowHref = proposal.state === "confirmed" && outcome !== null && typeof outcome.href === "string" && FLOW_HREF.test(outcome.href) ? outcome.href : null;
  const reviewAction = proposal.kind === "action" ? sharedActionPayload(payload) : null;
  const setup = reviewAction?.operation === "sweep_file" || reviewAction?.operation === "crew_enable"
    ? setupSnapshot.safeParse(reviewAction.state.setup).data : undefined;
  const pending = proposal.state === "pending" && !inert;
  const told = proposal.sent ?? newTaskSent(proposal);
  // What the Lead told an agent, or changed in its crew by itself: one line, not a card to read.
  if (proposal.crew || told) return {
    id: proposal.id, kind: proposal.kind, label: told?.name ?? "Crew chat", state: "confirmed", data: false, ...(proposal.crew && { crew: proposal.crew }), ...(told && { sent: told }), lines: [], card: null, said,
    note: null, primary: null, dismissable: false, links: told || proposal.crew?.task ? [parseLeadLink("Open the task", taskHref(told?.task ?? proposal.crew!.task!))] : [],
  };
  if (flowHref && workflowOperation(reviewAction?.operation)) return {
    id: proposal.id, kind: "action", label: reviewAction.operation === "flow_create" ? "Workflow created" : "Workflow started",
    state: "confirmed", data: false, lines: [], card: null, said: null, note: null, primary: null, dismissable: false,
    links: [parseLeadLink("Open workflow", flowHref)],
  };
  if (pending && workflowOperation(reviewAction?.operation)) return {
    ...(!!reviewAction.state["compiled"] && { workflowDraft: workflowCardData(reviewAction.request["definition"]) }),
    id: proposal.id, kind: "action", workflow: true, label: reviewAction.operation === "flow_create" ? "Create workflow" : "Start workflow",
    state: "pending", data: false, lines: [], card: null, said: null, note: null, links: [], dismissable: true,
    primary: { kind: "link", label: "Review workflow", href: sharedActionReviewPath(proposal.id), task: null, tab: null },
  };

  let primary: LeadChatCard["primary"] = null;
  if (pending) {
    if (reviewAction !== null && sharedActionNeedsReview(reviewAction)) {
      const href = sharedActionReviewPath(proposal.id);
      const parsed = parseLeadLink(reviewAction.operation === "task_start" ? "Review and start" : "Review action", href);
      primary = { kind: "link", label: parsed.label, href: parsed.href, task: parsed.task, tab: parsed.tab };
    } else if (proposal.kind === "control") {
      if (isChatControl(payload["control"])) {
        const href = chatControlHref(payload["control"], task, payload["run"], payload["project"]);
        const parsed = parseLeadLink(CHAT_CONTROLS[payload["control"]].label, href);
        primary = { kind: "link", label: parsed.label, href: parsed.href, task: parsed.task, tab: parsed.tab };
      }
    } else if (proposal.kind === "cancel") {
      const href = taskHref(task);
      const parsed = parseLeadLink("Open task", href);
      primary = { kind: "link", label: parsed.label, href: parsed.href, task: parsed.task, tab: parsed.tab };
    } else {
      primary = {
        kind: "confirm",
        label: sentence(action),
        irreversible,
        native: proposal.kind === "task_action" && payload["operation"] === "resume",
      };
    }
  }

  const links: LeadChatLink[] = [];
  if (proposal.state === "confirmed") {
    const receiptTask = filedTask ?? proposal.taskCurrent;
    if (receiptTask) {
      links.push(parseLeadLink(proposal.kind === "task" ? "Open the new task" : "Open the task", taskHref(receiptTask)));
    }
    if (flowHref !== null) {
      links.push(parseLeadLink("Open workflow", flowHref));
    }
  } else if (task !== "" && TASK_ID_RE.test(task)) {
    links.push(parseLeadLink(`Peek ${task}`, taskHref(task)));
  }

  const note = proposal.state === "pending" && inert
    ? PROPOSAL_WAIT_REASON
    : pending && proposal.kind === "cancel"
      ? "Cancelling is confirmed on the task itself."
      : proposal.state === "dismissed"
        ? "Dismissed."
        : proposal.state === "expired"
          ? "Expired — this conversation moved on."
          : null;

  return {
    id: proposal.id,
    kind: proposal.kind,
    label: proposal.state === "confirmed" && proposal.taskNeedTitle ? proposal.taskNeedTitle : label,
    ...(setup && {setup:{...setup,reason:publicChatText(setup.reason,160),
      alternatives:setup.alternatives.map(option=>({...option,name:publicChatText(option.name,40)}))}}),
    ...(proposal.taskHeadline ? { taskHeadline: proposal.taskHeadline, taskCurrent: proposal.taskCurrent } : {}),
    ...(proposal.taskNeed ? { taskNeed: proposal.taskNeed } : {}),
    state: proposal.state as LeadChatCard["state"],
    data: false,
    lines,
    card: null,
    said: proposal.state === "confirmed" || proposal.state === "refused" ? said : null,
    note,
    primary,
    dismissable: pending && proposal.kind !== "control",
    links,
  };
}

export type LeadChatReadInput = {
  repos?: readonly string[];
  room: string;
  session: number | null;
  leadName: string;
  canSend: boolean;
  problem: string | null;
  project: string | null;
  messages: LeadMessage[];
  proposals: LeadProposal[];
  decisions: Map<number, Decision>;
  pending: LeadTurn | null;
  ask: LeadAsk | null;
  staleAsk?: number | null;
  asks: Map<number, LeadAsk>;
  queue?: Map<number, LeadQueueRow>;
};

/** Project the central Lead conversation into the typed `LeadChat` engine contract. */
export function leadChatOf(input: LeadChatReadInput): LeadChat {
  const inert = input.pending !== null;
  const openAskTurn = inert ? null : input.ask?.turn ?? null;

  // Map each assistant reply to the operator message(s) it answered so reply-shaping matches `/chat`.
  const askedBy = new Map<number, string>();
  const questions = new Map<number, string>();
  for (const m of input.messages) {
    if (m.turn === null) continue;
    if (m.role === "operator") {
      const prev = questions.get(m.turn);
      questions.set(m.turn, prev === undefined ? m.text : `${prev}\n${m.text}`);
    } else if (questions.has(m.turn)) {
      askedBy.set(m.id, questions.get(m.turn)!);
    }
  }

  let pendingProposals = 0;
  // A message removed while it waited has no words left: it leaves the conversation.
  const removed = new Set([...input.queue?.values() ?? []].filter(row => row.status === "cancelled").map(row => row.message));
  const messages: LeadChat["messages"] = displayLeadMessages(input.messages.filter(m => m.text !== "" || !removed.has(m.id))).map(m => {
    const cards: LeadChatCard[] = m.role === "operator" || (m.turn === null && !m.carried)
      ? []
      : cardsFirst(proposalsFor(m, input.proposals).filter(p => cardInReach(p, input.repos ?? []))).map(p => {
          const decision = typeof p.payload["decision"] === "number" ? input.decisions.get(p.payload["decision"]) ?? null : null;
          const card = projectLeadCard(p, inert, decision);
          if (!card.data && card.state === "pending" && card.primary?.kind === "confirm") {
            pendingProposals += 1;
          }
          return card;
        });
    const rawAsk = m.role === "assistant" && m.turn !== null ? input.asks.get(m.turn) ?? null : null;
    const ask = rawAsk === null
      ? null
      : {
          turn: rawAsk.turn,
          question: rawAsk.question,
          options: [...rawAsk.options],
          open: rawAsk.turn === openAskTurn,
          stale: rawAsk.turn === input.staleAsk,
        };
    const text = m.role === "assistant"
      ? shapeReply(m.text, { structured: true, ...(askedBy.has(m.id) ? { asked: askedBy.get(m.id)! } : {}) })
      : m.text;
    const setup = m.role === "operator" ? personSetup(input.queue?.get(m.id)?.context?.setup) : undefined;
    return {
      id: m.id,
      ...(setup && { setup }),
      ...(m.crew && { crew: { board: m.crew.board, job: publicChatText(m.crew.job, 200) } }),
      ...(m.pageRefs ? { pageRefs: m.pageRefs } : {}),
      role: m.role,
      text,
      ...(m.automatic ? { automatic: true } : {}),
      ...(m.updateTitle ? { updateTitle: m.updateTitle } : {}),
      ...(m.earlierUpdate ? { earlierUpdate: true } : {}),
      activity: m.activity,
      ...shownWork(
        m.work,
        cards.length > 0 || ask?.open === true || m.role === "operator",
        m.role === "assistant"
          ? (askedBy.has(m.id) ? { asked: askedBy.get(m.id)! } : {})
          : undefined,
      ),
      createdAt: m.createdAt,
      cards,
      ask,
    };
  });

  const queued: LeadChat["queued"] = [];
  if (input.queue !== undefined) {
    const textById = new Map(input.messages.map(m => [m.id, m.text]));
    for (const row of input.queue.values()) {
      const status: LeadChat["queued"][number]["status"] | null =
        row.status === "queued" ? "queued"
        : row.status === "running" && row.turnId === null ? "starting"
        : row.status === "cancelled" ? "cancelled"
        : row.status === "failed"
          ? (row.turnId === null ? "failed" : row.error === LEAD_STOPPED_NOTICE ? "stopped" : "no_answer")
        : row.status === "uncertain" ? "uncertain"
        : null;
      if (status === null || (status === "cancelled" && textById.get(row.message) === "")) continue;
      const detail = status === "queued"
        ? (row.error?.startsWith("Waiting: ") ? row.error.slice("Waiting: ".length) : input.pending !== null ? WILL_BE_READ_NEXT : WAITING_FOR_ANSWER)
        : status === "starting"
          ? null
          : row.error ?? (
              status === "uncertain"
                ? "Delivery could not be confirmed. Nothing was sent again."
                : status === "stopped"
                  ? LEAD_STOPPED_NOTICE
                  : status === "no_answer"
                    ? "Delivered with no answer. Send your message again."
                    : "It was not sent."
            );
      queued.push({ id: row.message, text: textById.get(row.message) ?? "", status, detail });
    }
  }

  return {
    version: ENGINE_API_VERSION,
    room: input.room,
    session: input.session,
    leadName: input.leadName,
    canSend: input.canSend,
    problem: input.problem,
    project: input.project,
    busy: inert,
    pendingProposals,
    queued,
    messages,
  };
}
