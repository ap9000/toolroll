import { EngineError } from "../engine-error.js";
import type { SharedAction } from "../contracts/chat-actions.js";
import { getFinding } from "../findings.js";
import { releaseCheckScope } from "../scope.js";
import { belongsToRelease } from "../release-authority.js";
import { createHash } from "node:crypto";
import type { Store } from "../store.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { phoneStanding, activePasskeyLease, sessionRequested, verifyBoundPhoneAction, deviceApprovalWindowMinutes, PHONE_COVERAGE, renewPasskeyLease, checkPasskeyAction, verifyPasskeyAction, verifyPasskeyLease } from "./passkey-gate.js";
import { canonicalJson, passkeyProofDetail, type VerbChallengeBinding, type WebAuthnAssertionPayload } from "./webauthn.js";

type Params = Record<string, unknown>;
type Act = keyof typeof PHONE_COVERAGE | "none";
const routes = {
  "device.hello": "none", "device.self.revoke": "none", "whats-new": "none", "thread.opened": "none",
  "appearance.read": "none", "appearance.save": "none", "work.rows": "none", "decide.deck": "none",
  "task.steps": "none", "task.conversation.read": "none", "task.diff": "none", "task.result": "none", "task.result.image": "none", "task.approval.read": "none",
  "release.card": "none", "agents.live": "none", "run.diff": "none", "run.window.read": "none",
  "run.watch.subscribe": "none", "workspace.events": "none", "push.register.v1": "none",
  "passkey.status": "none", "passkey.activity": "none", "passkey.lock": "none", "passkey.unlock": "unlock",
  "passkey.register.begin": "enroll", "passkey.register.finish": "enroll", "approval.challenge": "none",
  "task.respond": "flow.task-reply", "task.scope": "flow.task.scope", "finding.close": "flow.finding.close",
  "task.approve": "approve", "release.approve": "release", "task.accept": "accept", "task.land": "land",
  "task.ship": "ship", "task.resume": "resume", "passkey.policy": "policy",
  "models.read.v1": "none", "models.set.v1": "policy.models", "agents.check.v1": "none",
  "agents.signin.read.v1": "none", "agents.signin.start.v1": "policy.agent-sign-in", "agents.signin.cancel.v1": "none",
  // Only for the sign-in this phone started with a passkey, and only while it waits for one.
  "agents.signin.code.v1": "none",
  "update.status.v1": "none", "update.start.v1": "update.start", "update.cancel.v1": "update.cancel", "update.rollback.v1": "update.rollback",
  "workflow.list": "none", "workflow.open": "none", "workflow.preview": "none", "workflow.confirm": "flow.workflow",
  "workflow.change": "workflow", "workflow.say": "none", "workflow.adjust": "none", "workflow.presets": "none",
  "workflow.skill.read": "none", "workflow.skill.act": "workflow", "flow.card.read": "none", "flow.card.decide": "flow.decide", "flow.card.choose": "flow.choose",
  "chat.read": "none", "chat.send": "none", "chat.stop": "none", "chat.reorder": "control", "chat.queued.remove": "control",
  "chat.new": "none", "chat.card.confirm": "lead", "chat.card.dismiss": "none", "chat.watch.subscribe": "none",
  "chat.upload.begin": "none", "chat.upload.part": "none", "chat.upload.finish": "none", "chat.upload.cancel": "none",
  "chat.attachment.read": "none", "team.leads.v1": "none", "team.lead.create.v1": "control",
  "chat.direct.move.read": "none", "chat.direct.move.reply": "direct",
  "chat.direct.move.target": "none", "chat.direct.move.preview": "none", "chat.direct.move.check": "none",
  "chat.direct.move.seal": "direct", "chat.direct.move.receive": "direct",
  "chat.direct.list": "none", "chat.direct.read": "none", "chat.direct.diff": "none", "chat.direct.start": "direct",
  "chat.direct.send": "direct", "chat.direct.queue": "direct", "chat.direct.secret": "policy.secret",
  "chat.direct.secret.choices": "policy.secret", "chat.direct.steps": "none", "chat.direct.step": "direct",
  "chat.direct.turbo": "direct", "chat.direct.stop": "none", "chat.direct.terminal.challenge": "none",
  "chat.direct.terminal.commit": "terminal.start-and-control", "chat.direct.terminal.close": "none",
  "canvas.projects": "none", "canvas.list": "none", "canvas.screen.thumb": "none", "canvas.screen.image": "none",
  "canvas.pins": "none", "canvas.pin.create": "none", "canvas.pin.task": "none", "canvas.pin.status": "none",
  "canvas.capture.start": "none", "canvas.capture.status": "none", "canvas.pages.list": "none",
  "canvas.page.read": "none", "canvas.page.choose": "none",
  "roadmap.board": "none", "roadmap.column": "none", "roadmap.item": "none", "roadmap.events": "none", "roadmap.schema": "none",
  "roadmap.views": "none", "roadmap.item.create": "none", "roadmap.item.update": "none", "roadmap.move": "none",
  "roadmap.archive": "none", "roadmap.label": "none", "roadmap.dep": "none", "roadmap.comment": "none",
  "roadmap.promote.preview": "none", "roadmap.promote": "none",
  "task.workflows": "none", "task.workflows.save": "policy.models",
  "task.projects": "none", "task.link.read": "none", "task.create": "none", "task.revise": "send-back",
  "decision.answer": "answer", "list.preferences": "none", "list.set": "none", "task.archive": "restore",
  "task.delete": "restore", "task.restore": "restore", "task.unhold": "unhold", "task.requeue": "retry", "task.recover": "policy",
  "task.result.retry": "retry",
  "lead.pins.read": "none", "lead.pins.set": "none", "lead.pins.reorder": "none", "lead.crew.read": "none",
  "crew.board.list": "none", "crew.board.read": "none", "crew.board.thread": "none", "crew.board.spend": "none",
  "crew.board.configure": "none", "crew.board.post": "none", "crew.board.reply": "none", "crew.board.resolve": "none",
  "crew.board.redirect": "none", "crew.board.stop": "none", "crew.note.again": "none", "crew.answer.change": "none",
  "task.plan": "retry", "task.replan": "send-back", "task.decline": "decline", "task.steer": "none",
  "task.stop": "none", "task.pause": "none", "harness_problem.dismiss": "none",
  "browser.profiles": "none", "browser.open": "none", "browser.frame": "none", "browser.input": "browser",
  "browser.takeover": "none", "browser.credentials": "policy.secret", "browser.credential.fill": "policy.secret",
  "terminal.settings.v1": "none", "terminal.save.v1": "terminal.access", "terminal.list.v1": "none",
  "terminal.attach.v1": "none", "terminal.challenge.v1": "none", "terminal.commit.v1": "terminal.control", "terminal.operation.v1": "none",
} as const satisfies Record<string, Act>;

export const cardActs = {
  stop: "none", retry: "retry", plan: "retry", wait_for: "none", stop_waiting: "policy",
  run_checks: "none", run_full_checks: "none", add_tests: "none",
  finding_send: "none", finding_resend: "none", memory_decide: "control", lesson_decide: "control", lead_about_you: "control",
  crew_enable: "none", lead_identity: "control", task_archive: "restore", task_restore: "restore", suggestion_not_now: "none",
  trial_stop: "none", mode_revoke: "none", flow_unattended_off: "none", flow_browser_off: "none",
  flow_trigger_pause: "workflow", flow_archive: "workflow", decision_record: "answer", worker_note: "none",
  subagent_note: "none", subagent_ask: "none", subagent_answer: "answer",
} as const satisfies Record<string, Act>;

export function cardAct(kind: string, operation: unknown, question?: unknown): Act {
  if (kind === "steer" && question != null) return "flow.task-reply";
  if (kind === "steer" && operation === "resume") return "lead";
  if (kind === "hold") return "control";
  if (kind === "answer") return "answer";
  if (kind === "task_action" || kind === "action") {
    if (typeof operation !== "string" || !Object.hasOwn(cardActs, operation)) throw Error("Unknown card.");
    return cardActs[operation as keyof typeof cardActs];
  }
  if (["task", "next", "reserve", "steer"].includes(kind)) return "none";
  throw Error("Unknown card.");
}

export function phoneAct(method: string, params: Params): Act {
  if (!Object.hasOwn(routes, method)) throw Object.assign(Error("Not allowed."), { code: "route_not_allowed" });
  if (method === "task.create" && typeof params.preset === "string" && params.preset.trim() !== "") return "workflow";
  if (method === "workflow.change") {
    const change = params.change as Params | undefined;
    if (change && (change.act === "option" || change.act === "pause" || change.act === "wait-to-merge")) return "workflow.tap";
  }
  if (method === "browser.open" && typeof params.url === "string" && params.url.trim() !== "") return "browser";
  if (method === "passkey.policy" && params.action === "commands") return "policy.commands";
  if (method === "models.set.v1" && params.action === "routing") return "policy.routing";
  if (method === "task.respond" && params.action === "check-stop") return "flow.check-stop";
  if (method === "passkey.policy" && params.action === "fast") return "policy.fast";
  if (method === "task.recover" && (params.action === "retry" || params.action === "recheck")) return "retry";
  if (method === "task.recover" && params.action === "route") return "policy.models";
  if (method === "task.respond" && params.action === "release-hold") return "flow.release-hold";
  if (method === "task.archive" && params.challenge !== undefined) return "flow.task.archive";
  if (method === "task.pause" && params.mode === "resume") return "resume";
  if (method === "task.accept" && params.publish === true) return "publish";
  if (method === "task.ship" && params.anyway === true) return "exception";
  if (method === "chat.direct.turbo" && params.action === "pause" || method === "chat.direct.step" && params.decision === "deny") return "none";
  if ((method === "chat.direct.send" || method === "chat.direct.queue") && params.sendAnyway) return "policy.secret";
  return routes[method as keyof typeof routes];
}

const signed = Symbol("signed phone change");
type Signed = { digest: string; challenge: string; assertion: WebAuthnAssertionPayload };
export function phoneParams(method: string, params: Params): Params {
  phoneAct(method, params);
  if (!Object.hasOwn(params, "phoneAct")) return params;
  const { body, salt, challenge, assertion } = params.phoneAct as Params;
  if (Object.keys(params).length !== 1 || typeof body !== "string" || typeof salt !== "string" || salt.length < 32 || salt.includes("\n") || typeof challenge !== "string")
    throw Object.assign(Error("Invalid confirmation."), { code: "invalid_params" });
  const target = JSON.parse(body);
  if (!target || typeof target !== "object" || Array.isArray(target)) throw Error("Invalid request.");
  const digest = createHash("sha256").update([salt, method, body].join("\n")).digest("hex");
  return Object.defineProperty(target, signed, { value: { digest, challenge, assertion } });
}

export function signedPhoneAct(params: Params) { return Object.hasOwn(params, signed); }

export class PhoneProofRequired extends EngineError {
  constructor(readonly live: boolean, readonly legacy = false) { super("passkey_step_up_required", live ? "Confirm this change with your passkey." : "Unlock changes with your passkey."); }
}

// Exact challenges need the original assertion, not a new whole-request signature.
export class BoundProofRequired extends EngineError {
  constructor() { super("passkey_step_up_required", "Confirm this change with your passkey."); }
}

export function protectedProject(store: Store, repo: string) {
  const rules = store.approvalRules(repo);
  return rules.protectProject || rules.protectedPaths.length > 0;
}

export function taskNeedsLive(store: Store, task: string, repo = store.lookupRef(task)?.repo) {
  if (repo && protectedProject(store, repo)) return true;
  const ancestry = store.revisionAncestryStatus(task);
  return ancestry.problem !== null || ancestry.chain.some(id => releaseCheckScope(store.getScope(id)) || belongsToRelease(store, id));
}

type TaskBinding = Extract<VerbChallengeBinding, { verb: "flow"; taskId: string }>;

export function taskChangeNeedsLive(store: Store, binding: TaskBinding, account: string) {
  const live = binding.action === "task.archive" || binding.action === "finding.close"
    ? familyNeedsLive(store, binding.taskId, account) : taskNeedsLive(store, binding.taskId);
  return live || ("exception" in binding && binding.exception);
}

export function familyNeedsLive(store: Store, task: string, account: string, linked?: readonly (string | null)[]) {
  const family = store.taskFamilyOf(task, null, true);
  if (!family || family.problem) return true;
  // A Lead card or finding can name any version. Include the same item and board as restoreTaskFamily,
  // even before the restore guard runs, so a refusal leaves the card pending.
  const projects = new Set(family.versions.map(v => v.repo));
  if (linked) {
    for (const repo of linked) projects.add(repo);
  } else {
    const links = store.handle.prepare(`SELECT i.repo AS item, b.repo AS board FROM task_archive a
      LEFT JOIN roadmap_item i ON i.id = a.roadmap_item_id LEFT JOIN roadmap_board b ON b.id = i.board_id
      WHERE a.task_ref = ? AND a.roadmap_item_id IS NOT NULL`);
    for (const version of family.versions) {
      const row = links.get(version.refId);
      if (row) {
        projects.add(typeof row.item === "string" ? row.item : null);
        if (typeof row.board === "string") projects.add(row.board);
      }
    }
  }
  for (const repo of projects) {
    if (!store.accountCanAccess(account, repo)) throw new EngineError("not_found", "No such task.");
  }
  return [...projects].some(repo => repo === null || protectedProject(store, repo)) ||
    family.versions.some(v => taskNeedsLive(store, v.id, v.repo));
}

export function authorizePhoneCard(store: Store, p: PairedDevicePrincipal, params: Params, now: Date,
  kind: string, payload: Params, shared: SharedAction | null, sensitive = false) {
  const operation = shared?.operation ?? payload.operation ?? payload.mode;
  const verb = cardAct(kind, operation, payload.question);
  // Stopping never waits for a passkey, on protected work too.
  if (operation === "stop" || operation === "trial_stop") return;
  const task = shared?.operation === "finding_resend" ? getFinding(store, Number(shared.request.finding))?.taskId
    : shared?.state.task ?? payload.task;
  const repo = shared?.repo ?? (typeof task === "string" ? store.lookupRef(task)?.repo ?? null : null);
  const family = shared && ["task_archive", "task_restore", "finding_send", "finding_resend"].includes(shared.operation);
  const live = family ? typeof task !== "string" || familyNeedsLive(store, task, p.accountName)
    : typeof task === "string" ? taskNeedsLive(store, task, repo) : !!repo && protectedProject(store, repo);
  return authorizePhoneChange(store, p, "chat.card.confirm", params, repo, now, live || sensitive, verb);
}

export function authorizePhoneChange(store: Store, p: PairedDevicePrincipal, method: string, params: Params, repo: string | null, now: Date, sensitive: boolean | TaskBinding = false, card?: Act, preview = false) {
  const route = phoneAct(method, params);
  const verb = route === "lead" && card ? card : route;
  if (verb === "none" && !sensitive) return;
  const { accountName, deviceId } = p;
  const scope = { accountName, repo, ...(repo === null && { anyProject: true as const }), now };
  const once = (params as { [signed]?: Signed })[signed];
  const binding = typeof sensitive === "boolean" ? undefined : sensitive;
  const live = (typeof sensitive === "boolean" ? sensitive : taskChangeNeedsLive(store, sensitive, accountName)) ||
    verb === "none" || PHONE_COVERAGE[verb] === "live" || !deviceApprovalWindowMinutes(store, deviceId);
  // Existing task prompts bind the displayed task, target and edits. A signed RPC instead binds the entire request.
  // Never fall back to the window when an assertion or an exact challenge fails.
  const bound = binding && params.challenge !== undefined;
  if (binding && !bound) {
    if (params.assertion !== undefined || params.useFreshSession !== undefined)
      throw new EngineError("passkey_failed", "Review the task again to confirm this change.");
    // Only the original archive route predates exact task challenges.
    if (!once && binding.action !== "task.archive") throw new PhoneProofRequired(true);
  }
  const useWindow = !once && (!bound || sessionRequested(params));
  const sessionId = useWindow && !live ? activePasskeyLease(store, deviceId, accountName, now)?.id : undefined;
  const verify = () => {
    if (bound) {
      const challenge = params.challenge;
      if (useWindow && live) throw new BoundProofRequired();
      if (once || typeof challenge !== "string" || verb !== `flow.${binding.action}`)
        throw new EngineError("passkey_failed", "Confirm this change with your passkey.");
      const result = verifyBoundPhoneAction(store, { ...scope, verb: "flow", expectedBinding: binding, ...(preview && { preview: true }),
        proof: useWindow ? { kind: "lease", deviceId, sessionId: sessionId ?? "", challenge }
          : { deviceId, challenge, assertion: params.assertion as WebAuthnAssertionPayload } });
      if (useWindow && !sessionId && !result.ok && result.code === "step_up_required") throw new BoundProofRequired();
      return result;
    }
    if (once) return (preview ? checkPasskeyAction : verifyPasskeyAction)(store, { ...scope, verb: "policy",
      expectedBinding: { verb: "policy", action: "phone", digest: once.digest }, proof: { deviceId, challenge: once.challenge, assertion: once.assertion } });
    return verb !== "none" && sessionId && verifyPasskeyLease(store, { ...scope, verb, proof: { kind: "lease", deviceId, sessionId } });
  };
  const result = verify();
  if (!result || !result.ok) {
    if (bound) throw new EngineError("passkey_failed", "This confirmation changed or expired. Review the task again.");
    throw new PhoneProofRequired(live || !!once, verb !== "none" && PHONE_COVERAGE[verb] === "routine");
  }
  if (preview) return;
  store.recordAction({ at: now.toISOString(), actor: accountName, repo, taskId: binding?.taskId ?? null,
    runId: binding && "runId" in binding ? binding.runId : null, source: "request",
    action: bound ? binding.action : method + " proved", outcome: useWindow ? "passkey-fresh" : "passkey",
    detail: passkeyProofDetail({ ...result, at: now, generation: result.accountGeneration, pairedDeviceId: deviceId, verb: bound ? "flow" : "policy",
      digest: once?.digest ?? binding?.sawDigest ?? createHash("sha256").update(canonicalJson(params)).digest("hex") }) });
  const stands = phoneStanding(store, result, repo);
  return {
    live: !useWindow,
    valid: (at: Date) => stands() && (!sessionId || activePasskeyLease(store, deviceId, accountName, at)?.id === sessionId),
    committed: (at: Date) => { if (sessionId) renewPasskeyLease(store, { deviceId, accountName, id: sessionId, now: at }); },
  };
}

export function workflowNeedsLive(store: Store, repo: string, terms: unknown, operation?: string): boolean {
  if (operation === "merge" || operation === "schedule" || operation === "wait-to-merge") return true;
  function sensitive(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const row = value as Params;
    if (row.kind === "schedule" || row.kind === "plane-review" || row.kind === "release") return true;
    if (typeof row.repo === "string" && protectedProject(store, row.repo)) return true;
    return Object.entries(row).some(([key, item]) =>
      (["merge", "schedule", "release", "anyway", "secret", "secrets"].includes(key) &&
        !!item && (!Array.isArray(item) || item.length > 0)) || sensitive(item));
  }
  return protectedProject(store, repo) || sensitive(terms);
}
