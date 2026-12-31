import { randomBytes } from "node:crypto";
import type { TerminalHost, StartReservation, WriterState } from "../live-terminal.js";
import { ALL_PROJECTS, isLevel } from "../terminal-grants.js";
import type { Store } from "../store.js";
import { terminalLedgerState } from "../terminal-catalog.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activePasskeyLease, renewPasskeyLease, sessionRequested, verifyBoundPhoneAction, verifyPasskeyLease } from "./passkey-gate.js";
import { listActiveAccountPasskeys, savePasskeyChallenge } from "./store.js";
import { digest, requireTerminal, TerminalRefusal, type TerminalAccess } from "./terminal-access.js";
import { TerminalStream, type Authority, type TerminalSink } from "./terminal-stream.js";
import { buildActionChallenge, PASSKEY_RP_ID, type WebAuthnAssertionPayload } from "./webauthn.js";

export const TERMINAL_FEATURE = "terminals.v1";
export const TERMINAL_SETTINGS = "terminal.settings.v1";
export const TERMINAL_METHODS = new Set([TERMINAL_SETTINGS, "terminal.save.v1",
  "terminal.list.v1", "terminal.attach.v1", "terminal.challenge.v1", "terminal.commit.v1", "terminal.operation.v1"]);
export type TerminalHandlers = { access: TerminalAccess; host: TerminalHost; store: Store; label(): string; subscribe?(check: () => void): () => void };

type Params = Record<string, unknown>;
function fields(body: Params, ...keys: string[]) {
  requireTerminal(keys.length === Object.keys(body).length && keys.every(key => Object.hasOwn(body, key)), "invalid_params");
}
function id(value: unknown) {
  requireTerminal(typeof value === "string" && /^[a-f0-9]{32}$/.test(value), "invalid_params");
  return value;
}
function assertion(value: unknown): WebAuthnAssertionPayload {
  requireTerminal(value && typeof value === "object" && !Array.isArray(value), "invalid_params");
  fields(value as Params, "credentialId", "authenticatorData", "signature", "userHandle", "clientDataJSON");
  requireTerminal(Object.values(value).every(v => typeof v === "string" && /^[A-Za-z0-9_-]{1,8192}$/.test(v)), "invalid_params");
  return value as WebAuthnAssertionPayload;
}

type Target = { action: "control"; stream: TerminalStream; writer: WriterState } |
  { action: "start-and-control"; ticket: StartReservation; from: { task: string; run: number; revision: string } | null };
type Review = { target: Target; operation: string; project: string; principal: string; revision: number; policy: string;
  challenge: string; scopeDigest: string; at: number; monotonicExpiry: number; terminal: string; lock: number };
type StartCommit = { repo: string; revision: string | undefined; commit: string };

export class TerminalConnection {
  private readonly connection = randomBytes(16).toString("hex");
  private review: Review | undefined;
  private pendingAccess: { challenge: string; at: number; deadline: number } | undefined;
  private first: { operation: string; ticket: StartReservation; authority: Authority; until: number } | undefined;
  private lockVersion = 0;
  private starting = false;
  stream: TerminalStream | undefined;
  private get db() { return this.handlers.store.handle; }

  constructor(private handlers: TerminalHandlers, private p: PairedDevicePrincipal, private route: string | null,
    private now: () => number, private connected: () => boolean) {}

  lock() {
    this.lockVersion++;
    this.pendingAccess = undefined;
    this.review = undefined;
    this.first = undefined;
    this.stream?.release("locked");
  }

  attach(params: Params, sink: TerminalSink) {
    const retain = "retainRevision" in params;
    fields(params, "terminal", ...("operation" in params ? ["operation"] : []), ...(retain ? ["retainRevision"] : []));
    requireTerminal(!this.stream && this.connected(), "too_many_streams");
    const terminal = id(params.terminal);
    const { access, host } = this.handlers;
    const { a } = access.visible(this.p, this.route, host.get(terminal));
    requireTerminal(!retain || params.retainRevision === a.revision);
    const stamp = access.policy(this.p, a.repo);
    const initial = this.first;
    const operation = "operation" in params ? id(params.operation) : null;
    const redeem = initial && initial.operation === operation && initial.ticket.id === terminal && this.now() < initial.until;
    requireTerminal(!host.viewerLimitReached(terminal, redeem ? initial.ticket : undefined), "too_many_viewers");
    if (initial?.ticket.id === terminal) this.first = undefined;
    const stream = new TerminalStream(host, terminal, { ...sink, retain, subscribe: check => {
      const off = access.subscribe(check);
      const stop = this.handlers.subscribe?.(check);
      return () => { off(); stop?.(); };
    } }, () => {
      const again = access.visible(this.p, this.route, host.get(terminal), true).a;
      return this.connected() && again.principal === a.principal && again.revision === a.revision && again.level === a.level &&
        access.policy(this.p, a.repo) === stamp;
    }, redeem ? initial : undefined);
    this.stream = stream;
    return stream;
  }

  private read(r: Review) {
    const { access } = this.handlers;
    const a = access.read(this.p, this.route, r.project);
    requireTerminal(this.connected() && r.lock === this.lockVersion && a.principal === r.principal && a.revision === r.revision &&
      a.level === "control" && r.policy === access.policy(this.p, a.repo));
    return a;
  }

  /** The commit a start would use now, for exactly this project and task revision. Git is asked with the database free:
   * a save compares this with what it approves. Null when there is nothing to ask, or no answer. */
  private startCommit(r: Review): StartCommit | null {
    if (r.target.action === "control") return null;
    try {
      const { repo } = this.read(r), revision = r.target.from?.revision;
      return { repo, revision, commit: this.handlers.host.reviewedCommit(repo, revision) };
    } catch { return null; }
  }

  private scope(r: Review, seen: StartCommit | null) {
    const { host, access } = this.handlers;
    const a = this.read(r);
    const t = r.target;
    const base = { action: t.action, project: a.id, name: a.name, machine: this.handlers.label(), hardSeconds: 300, idleSeconds: 60 };
    if (t.action === "control") {
      const { meta } = access.visible(this.p, this.route, host.get(r.terminal));
      const current = host.writerState(r.terminal);
      requireTerminal(t.stream === this.stream && t.stream.liveEdge && t.stream.check() && current &&
        current.epoch === t.writer.epoch && current.identity === t.writer.identity, "control_changed");
      return { ...base, ...meta, attachment: t.stream.attachment, epoch: current.epoch, occupied: current.identity !== null };
    }
    requireTerminal(a.mayStart, "local_confirmation");
    const from = t.from && access.task(this.p, a.repo, t.from.task, t.from.run);
    requireTerminal(from?.revision === t.from?.revision && seen !== null && seen.repo === a.repo && seen.revision === from?.revision &&
      seen.commit === t.ticket.revision, "commit_changed");
    return { ...base, terminal: r.terminal, program: "shell", task: from?.task ?? null, run: from?.run ?? null, revision: t.ticket.revision,
      taskTitle: from?.title ?? null, source: from?.source ?? "project" };
  }

  private binding(r: Review, scope: object) {
    const target = r.target;
    const scopeDigest = digest({ scope, principal: r.principal, connection: this.connection, route: this.route, revision: r.revision,
      policy: r.policy, lock: r.lock, issued: r.at, owner: target.action === "control" ? target.writer.identity : target.ticket.viewer });
    return { verb: "terminal" as const, action: target.action, operation: r.operation, terminal: r.terminal, scopeDigest };
  }

  private challenge(params: Params) {
    this.review = undefined;
    const { access, host, store } = this.handlers;
    const { accountName, workspaceId, recoveryGeneration, deviceId } = this.p;
    let target: Target, project: string, terminal: string;
    if (params.action === "control") {
      fields(params, "action", "terminal", "attachment", "epoch");
      terminal = id(params.terminal);
      const stream = this.stream;
      requireTerminal(stream && stream.id === terminal && stream.attachment === id(params.attachment));
      project = access.visible(this.p, this.route, host.get(terminal)).a.id;
      const writer = host.writerState(terminal);
      requireTerminal(writer && writer.epoch === params.epoch, "control_changed");
      target = { action: "control", stream, writer };
    } else {
      fields(params, "action", "project", ...("task" in params ? ["task", "run"] : []));
      requireTerminal(params.action === "start-and-control" && typeof params.project === "string", "invalid_params");
      project = params.project;
      const a = access.read(this.p, this.route, project);
      requireTerminal(a.level === "control");
      requireTerminal(a.mayStart, "local_confirmation");
      let from = null;
      if ("task" in params) {
        requireTerminal(typeof params.task === "string" && params.task.length > 0 && params.task.length <= 200 &&
          typeof params.run === "number" && Number.isSafeInteger(params.run) && params.run > 0, "invalid_params");
        from = access.task(this.p, a.repo, params.task, params.run);
      }
      const limit = host.startLimit();
      if (limit) throw new TerminalRefusal(limit);
      const ticket = host.reserveStart(from?.revision ?? host.reviewedCommit(a.repo));
      terminal = ticket.id;
      target = { action: "start-and-control", ticket, from };
    }
    const a = access.read(this.p, this.route, project);
    const r: Review = { target, terminal, operation: randomBytes(16).toString("hex"), project, principal: a.principal,
      revision: a.revision, policy: access.policy(this.p, a.repo), at: this.now(), monotonicExpiry: performance.now() + 60_000, lock: this.lockVersion, challenge: "", scopeDigest: "" };
    const scope = this.scope(r, this.startCommit(r)), binding = this.binding(r, scope);
    const allowCredentials = listActiveAccountPasskeys(this.db, workspaceId, accountName, recoveryGeneration)
      .map(key => ({ id: key.credentialId, type: "public-key" }));
    requireTerminal(allowCredentials.length, "passkey_required");
    const { challenge, bindingJson } = buildActionChallenge({ workspaceId, recoveryGeneration, accountName, deviceId, binding });
    const expiresAt = new Date(r.at + 60_000).toISOString();
    store.transact(() => {
      this.read(r);
      savePasskeyChallenge(this.db, { kind: "terminal", workspaceId, accountName, deviceId, recoveryGeneration, challenge, bindingJson, expiresAt });
    });
    this.review = { ...r, challenge, scopeDigest: binding.scopeDigest };
    return { challenge, binding, scope, expiresAt, rpId: PASSKEY_RP_ID, allowCredentials, userVerification: "required" };
  }

  private row(operation: string) {
    return this.db.prepare("SELECT * FROM terminal_operation WHERE operation=? AND device=? AND actor=?")
      .get(operation, this.p.deviceId, this.p.accountName);
  }

  private receipt(operation: string) {
    const row = this.row(operation);
    requireTerminal(row && this.connected());
    const { access, host } = this.handlers;
    const a = access.read(this.p, this.route, String(row.project));
    requireTerminal(a.principal === row.principal);
    const terminal = String(row.terminal);
    const session = host.get(terminal);
    if (session) access.visible(this.p, this.route, session, true);
    let outcome = String(row.outcome);
    if (outcome === "reserved") {
      // Never infer a safe retry from a missing ledger row after a crash.
      const state = terminalLedgerState(this.db, terminal);
      outcome = session && state === "running" && row.action === "start-and-control" ? "started" : state === "starting" ? "reserved" : "unknown";
    }
    return { operation, terminal, action: row.action, outcome, epoch: row.epoch };
  }

  private audit(r: Review, outcome: string, epoch: number | null) {
    this.db.prepare("INSERT INTO terminal_audit VALUES (?,?,?,?,?,?,?,?)")
      .run(this.p.accountName, this.p.deviceId, r.terminal, r.target.action, r.operation, this.now(), epoch, outcome);
  }

  private finish(r: Review, outcome: string, epoch: number | null) {
    this.handlers.store.transact(() => {
      requireTerminal(this.db.prepare("UPDATE terminal_operation SET outcome=?, epoch=? WHERE operation=? AND outcome='reserved'")
        .run(outcome, epoch, r.operation).changes === 1);
      this.audit(r, outcome, epoch);
    });
  }

  private async commit(params: Params, active: () => boolean) {
    fields(params, "operation", "scopeDigest", "challenge", "assertion");
    const operation = id(params.operation);
    const proof = sessionRequested(params) ? null : assertion(params.assertion);
    const old = this.row(operation);
    if (old) {
      requireTerminal(old.proof === digest([params.challenge, proof]) && old.binding === params.scopeDigest);
      return this.receipt(operation);
    }
    requireTerminal(!this.starting, "start_pending");
    const r = this.review;
    requireTerminal(r && r.operation === operation && r.challenge === params.challenge && r.scopeDigest === params.scopeDigest);
    const { store, host } = this.handlers;
    const { deviceId, accountName } = this.p;
    let sessionId: string | undefined;
    const seen = this.startCommit(r);
    const a = store.transact(() => {
      const project = this.read(r);
      const expectedBinding = this.binding(r, this.scope(r, seen));
      const now = new Date(this.now());
      requireTerminal(active() && performance.now() < r.monotonicExpiry && expectedBinding.scopeDigest === r.scopeDigest && now.getTime() >= r.at && now.getTime() < r.at + 60_000);
      if (!proof) sessionId = activePasskeyLease(store, deviceId, accountName, now)?.id;
      const checked = verifyBoundPhoneAction(store, { accountName, repo: project.repo, verb: "terminal", expectedBinding, now,
        proof: proof === null ? { kind: "lease", deviceId, sessionId: sessionId ?? "", challenge: r.challenge } : { deviceId, challenge: r.challenge, assertion: proof } });
      requireTerminal(checked.ok, proof === null ? "passkey_step_up_required" : "passkey_failed");
      this.db.prepare("INSERT INTO terminal_operation VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'reserved')")
        .run(operation, deviceId, r.principal, r.project, r.terminal, accountName, r.target.action, digest([r.challenge, proof]), r.scopeDigest, now.getTime());
      this.audit(r, "reserved", r.target.action === "control" ? r.target.writer.epoch : null);
      return project;
    });
    this.review = undefined;
    const authority: Authority = {
      operation, typed: () => {
        if (sessionId) renewPasskeyLease(store, { ...this.p, id: sessionId, now: new Date(this.now()) });
      }, valid: () => {
        if (proof === null && (!sessionId || !verifyPasskeyLease(store, { accountName, repo: a.repo, verb: "terminal.control",
          now: new Date(this.now()), proof: { kind: "lease", sessionId, deviceId } }).ok)) return false;
        this.read(r);
        const row = this.row(operation);
        return row?.binding === r.scopeDigest && row.terminal === r.terminal && ["reserved", "started", "controlled"].includes(String(row.outcome));
      },
      audit: (outcome, epoch) => this.audit(r, outcome, epoch),
    };
    const t = r.target;
    if (t.action === "control") {
      const won = active() && t.stream.grant(authority, t.writer);
      try { this.finish(r, won ? "controlled" : "failed", won ? t.writer.epoch + 1 : null); }
      catch (error) { if (won) t.stream.release("failed"); throw error; }
    } else {
      const admit = () => {
        const now = this.startCommit(r);
        return store.transact(() => {
          if (!active() || !authority.valid() || this.row(operation)?.outcome !== "reserved") return "revoked";
          const current = this.binding(r, this.scope(r, now));
          return current.scopeDigest === r.scopeDigest ? null : "changed";
        });
      };
      this.starting = true;
      try {
        await host.start({ name: accountName, generation: a.generation }, a.repo, "shell", undefined, admit, t.from, t.ticket);
      } catch {
        this.finish(r, host.failedBeforeSpawn(t.ticket) ? "failed" : "unknown", null);
        return this.receipt(operation);
      } finally { this.starting = false; }
      this.finish(r, "started", null);
      if (active() && authority.valid()) this.first = { operation, ticket: t.ticket, authority, until: this.now() + 15_000 };
    }
    const receipt = this.receipt(operation);
    if (receipt.outcome === "started" || receipt.outcome === "controlled") authority.typed?.();
    return receipt;
  }

  offersSettings() {
    try { this.handlers.access.settingsContext(this.p, this.route); return true; }
    catch { return false; }
  }

  private settings() {
    const [all, ...rows] = this.handlers.access.options(this.p, this.route);
    requireTerminal(all && all.project === ALL_PROJECTS);
    return { device: this.p.deviceId, principal: all.principal, revision: all.revision,
      level: all.before, relay: all.previousRelay ?? "", approvedRelay: all.approvedRelay,
      projects: rows.map(row => ({ id: row.project, name: row.name, choice: row.inherited ? "inherit" : row.before,
        away: row.previousRelay !== null && row.previousRelay === row.approvedRelay })) };
  }

  private saveAccess(params: Params, active: () => boolean) {
    const signed = "challenge" in params;
    fields(params, "edit", ...(signed ? ["challenge", "assertion"] : []));
    requireTerminal(params.edit && typeof params.edit === "object" && !Array.isArray(params.edit), "invalid_params");
    const input = params.edit as Params;
    fields(input, "device", "principal", "revision", "before", "previousRelay", "level", "relay", "exceptions");
    const { device, principal, revision, before, previousRelay, level, relay, exceptions } = input;
    requireTerminal(device === this.p.deviceId && typeof principal === "string" && typeof revision === "number" &&
      Number.isSafeInteger(revision) && isLevel(before) && isLevel(level) && typeof previousRelay === "string" &&
      typeof relay === "string" && exceptions && typeof exceptions === "object" && !Array.isArray(exceptions), "invalid_params");
    const edit = { device, project: ALL_PROJECTS, principal, revision, before, previousRelay: previousRelay || null,
      level, relay: relay || null, exceptions: exceptions as Params };
    const { store, access } = this.handlers;
    const { accountName, deviceId, workspaceId, recoveryGeneration } = this.p;
    let approval: object | undefined, sessionId: string | undefined;
    access.change(this.p, edit, wider => {
      requireTerminal(active() && this.connected());
      if (!wider) {
        requireTerminal(!signed, "invalid_params");
        return true;
      }
      const at = this.now();
      const binding = { verb: "terminal" as const, action: "access" as const,
        scopeDigest: digest({ edit, connection: this.connection, route: this.route, lock: this.lockVersion, policy: access.policy(this.p, null) }) };
      if (!signed) {
        const allowCredentials = listActiveAccountPasskeys(this.db, workspaceId, accountName, recoveryGeneration)
          .map(key => ({ id: key.credentialId, type: "public-key" }));
        requireTerminal(allowCredentials.length, "passkey_required");
        const { challenge, bindingJson, wording } = buildActionChallenge({ workspaceId, recoveryGeneration, accountName, deviceId, binding });
        const expiresAt = new Date(at + 60_000).toISOString();
        savePasskeyChallenge(this.db, { kind: "terminal", workspaceId, accountName, deviceId, recoveryGeneration, challenge, bindingJson, expiresAt });
        this.pendingAccess = { challenge, at, deadline: performance.now() + 60_000 };
        approval = { challenge, verb: binding.verb, wording, expiresAt, rpId: PASSKEY_RP_ID, allowCredentials, userVerification: "required" };
        return "pending";
      }
      const pending = this.pendingAccess;
      requireTerminal(pending && pending.challenge === params.challenge && at >= pending.at &&
        at < pending.at + 60_000 && performance.now() < pending.deadline, "passkey_failed");
      const scope = { repo: null, anyProject: true as const, now: new Date(at) };
      if (sessionRequested(params)) sessionId = activePasskeyLease(store, deviceId, accountName, scope.now)?.id;
      const checked = verifyBoundPhoneAction(store, { ...scope, accountName, verb: "terminal", expectedBinding: binding,
        proof: sessionRequested(params) ? { kind: "lease", deviceId, sessionId: sessionId ?? "", challenge: pending.challenge } : { deviceId, challenge: pending.challenge, assertion: assertion(params.assertion) } });
      requireTerminal(checked.ok, sessionRequested(params) ? "passkey_step_up_required" : "passkey_failed");
      return true;
    }, { route: this.route });
    if (approval) return { saved: false, approval, edit: input };
    this.pendingAccess = undefined;
    if (signed && sessionId) renewPasskeyLease(store, { ...this.p, id: sessionId, now: new Date(this.now()) });
    return { saved: true };
  }

  async call(method: string, params: Params, active: () => boolean) {
    requireTerminal(active() && this.connected());
    if (method === TERMINAL_SETTINGS) {
      fields(params);
      const result = this.settings(), stamp = digest(result);
      return { result, valid: () => this.connected() && digest(this.settings()) === stamp };
    }
    if (method === "terminal.save.v1") {
      const result = this.saveAccess(params, active), pending = this.pendingAccess;
      return { result, valid: () => this.connected() && this.offersSettings() &&
        (result.saved || (this.pendingAccess === pending && !!pending && this.now() < pending.at + 60_000)) };
    }
    if (method === "terminal.list.v1") {
      fields(params);
      const list = () => this.handlers.access.list(this.p, this.route);
      const result = list(), stamp = digest(result);
      return { result, valid: () => this.connected() && digest(list()) === stamp };
    }
    if (method === "terminal.challenge.v1") {
      requireTerminal(!this.starting, "start_pending");
      const result = this.challenge(params), r = this.review!;
      return { result, valid: () => this.review === r && this.now() < r.at + 60_000 && this.binding(r, this.scope(r, this.startCommit(r))).scopeDigest === r.scopeDigest };
    }
    if (method === "terminal.operation.v1" || method === "terminal.commit.v1") {
      const operation = id(params.operation);
      if (method === "terminal.operation.v1") fields(params, "operation");
      const result = method === "terminal.commit.v1" ? await this.commit(params, active) : this.receipt(operation);
      return { result, valid: () => digest(this.receipt(operation)) === digest(result) };
    }
    throw new TerminalRefusal("route_not_allowed");
  }
}
