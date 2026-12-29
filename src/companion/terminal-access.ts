import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { canvasProjectId } from "../canvas-reads.js";
import { deviceActors } from "../engine-service.js";
import type { TerminalHost, TerminalSummary } from "../live-terminal.js";
import { ALL_PROJECTS, isLevel, projectGrant, widens, type Grant, type GrantOption, type Level } from "../terminal-grants.js";
import { projectName } from "../project.js";
import { terminalAdmission } from "../server/terminal-admission.js";
import type { ServerRuntime } from "../server/runtime.js";
import { canvasIdKey } from "./canvas.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { phoneApprovalPolicyOf, passkeyRequiredForApprovals } from "./passkey-gate.js";
import { getPairedDevice, listActiveAccountPasskeys } from "./store.js";
import { canonicalJson, PASSKEY_RP_ID } from "./webauthn.js";

export function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export class TerminalRefusal extends Error {
  constructor(readonly code = "not_found") { super("Terminal unavailable."); }
}

export function requireTerminal(ok: unknown, code?: string): asserts ok {
  if (!ok) throw new TerminalRefusal(code);
}

export type GrantChange = Grant & Pick<GrantOption, "project" | "principal" | "revision" | "before" | "previousRelay"> & {
  device: string; exceptions?: Record<string, unknown>;
};

export function terminalAccess(runtime: ServerRuntime, host: TerminalHost) {
  const { store } = runtime, db = store.handle;
  const listeners = new Set<() => void>();
  const subscribe = (check: () => void) => { listeners.add(check); return () => { listeners.delete(check); }; };
  const actor = deviceActors(runtime, { sameWorkspace: true });
  const admission = terminalAdmission(runtime);
  const projectId = (repo: string) => canvasProjectId(repo, canvasIdKey(store));
  function context(p: PairedDevicePrincipal) {
    requireTerminal(p.kind === "paired-device" && p.requestFromThisComputer === false && actor.stands(p));
    const account = store.accountOf(p.accountName);
    const device = getPairedDevice(db, p.deviceId);
    requireTerminal(device && account?.role === "approver" && store.isInstanceOperator(p.accountName) &&
      admission.operatorAllowed(p.accountName, account.generation));
    const setting = db.prepare("SELECT enabled, hosted_relay, changed_by FROM companion_access WHERE singleton=1").get();
    requireTerminal(setting?.["enabled"] === 1);
    const principal = digest([p.workspaceId, p.recoveryGeneration, p.accountName, account.generation, device.deviceId,
      device.phoneStaticPub.toString("hex"), device.createdAt]);
    // Only the relay this phone's own person turned on. Someone else's choice never reaches their terminals.
    const approvedRelay = typeof setting["hosted_relay"] === "string" && setting["changed_by"] === p.accountName ? setting["hosted_relay"] : null;
    return { principal, generation: account.generation, approvedRelay };
  }

  function grant(device: string, id: string, principal: string, approvedRelay: string | null = null) {
    const row = db.prepare("SELECT * FROM terminal_grant WHERE device=? AND project=?").get(device, id);
    // Older Macs saved only exceptions when the operator kept All projects off.
    if (!row && id === ALL_PROJECTS && !db.prepare("SELECT 1 FROM terminal_grant WHERE device=? LIMIT 1").get(device))
      return { inherited: false, revision: 0, level: "watch" as const, relay: approvedRelay };
    requireTerminal(!row || (Number.isSafeInteger(row["revision"]) && Number(row["revision"]) > 0));
    const current = row?.["principal"] === principal;
    // A stale explicit grant fails closed, even if the phone has a more permissive default.
    const inherited = id !== ALL_PROJECTS && (!row || row["principal"] === "inherit");
    return { inherited, revision: Number(row?.["revision"] ?? 0),
      level: current ? row["level"] as Level : "off" as const, relay: current ? row["relay"] as string | null : null };
  }

  function project(p: PairedDevicePrincipal, id: string) {
    return actor.as(p, () => {
      const c = context(p);
      const repo = runtime.consoleProjects().find(r => projectId(r) === id);
      requireTerminal(repo && realpathSync(repo) === repo && runtime.visible(repo) && admission.projectAllowed(p.accountName, repo));
      const stat = statSync(repo, { bigint: true });
      requireTerminal(stat.isDirectory());
      const principal = digest([c.principal, id, String(stat.dev), String(stat.ino)]);
      const all = grant(p.deviceId, ALL_PROJECTS, c.principal, c.approvedRelay);
      const local = grant(p.deviceId, id, principal);
      const { level, relay } = local.inherited ? all : local;
      // Both counters only advance. The sum also preserves legacy retainRevision values.
      return { repo, id, name: projectName(repo), principal, generation: c.generation, level, relay,
        approvedRelay: c.approvedRelay, inherited: local.inherited, revision: all.revision + local.revision,
        mayStart: admission.startProof(p).ok };
    });
  }

  function settingsContext(p: PairedDevicePrincipal, route: string | null) {
    const c = context(p);
    requireTerminal(route === null || route === c.approvedRelay);
    return c;
  }

  function review(p: PairedDevicePrincipal, route: string | null = null) {
    const c = settingsContext(p, route);
    const all = grant(p.deviceId, ALL_PROJECTS, c.principal, c.approvedRelay);
    const rows: GrantOption[] = actor.as(p, () => runtime.consoleProjects()).flatMap(repo => {
      try {
        const a = project(p, projectId(repo));
        return [{ project: a.id, name: a.name, principal: a.principal, revision: a.revision, before: a.level,
          previousRelay: a.relay, approvedRelay: a.approvedRelay, inherited: a.inherited }];
      } catch { return []; }
    });
    // The single Save binds every exception's folder, revision, level, route and inheritance
    // to the displayed review. Only the device principal is persisted for future projects.
    const defaults: GrantOption = { project: ALL_PROJECTS, name: "All projects", inherited: false,
      principal: digest([c.principal, c.approvedRelay, rows]), revision: all.revision,
      before: all.level, previousRelay: all.relay, approvedRelay: c.approvedRelay };
    return { defaults, rows, principal: c.principal };
  }

  function change(p: PairedDevicePrincipal, edit: GrantChange, prove: (widening: boolean) => boolean | "pending",
    phone?: { route: string | null }) {
    const saved = store.transact(() => {
      const { defaults, rows, principal } = review(p, phone?.route);
      const source = phone ? ["phone"] : [];
      const batch = edit.project === ALL_PROJECTS;
      const current = batch ? defaults : rows.find(row => row.project === edit.project);
      requireTerminal(current && edit.device === p.deviceId && current.principal === edit.principal &&
        current.revision === edit.revision && current.before === edit.before && current.previousRelay === edit.previousRelay);
      requireTerminal(isLevel(edit.level) && (edit.relay === null ||
        (edit.level !== "off" && typeof edit.relay === "string" && edit.relay === current.approvedRelay)));
      const changes: { row: GrantOption; next: Grant; inherit: boolean }[] = [];
      if (current.before !== edit.level || current.previousRelay !== edit.relay)
        changes.push({ row: current, next: edit, inherit: false });
      let widening = widens(current, edit);
      if (batch) {
        const choices = new Map(Object.entries(edit.exceptions ?? {}));
        for (const row of rows) {
          const original = row.inherited ? "inherit" : row.before;
          const choice = choices.has(row.project) ? choices.get(row.project) : original;
          requireTerminal(choice === "inherit" || isLevel(choice));
          const next = projectGrant(row, choice, edit);
          if (widens(row, next)) widening = true;
          choices.delete(row.project);
          const changed = choice !== original || (choice !== "inherit" && next.relay !== row.previousRelay);
          if (changed) {
            requireTerminal(choice === "inherit" || next.relay === null || next.relay === row.approvedRelay);
            changes.push({ row, next, inherit: choice === "inherit" });
          }
        }
        requireTerminal(!choices.size);
      } else requireTerminal(edit.exceptions === undefined);
      const unchanged = changes.length === 0;
      // The first exception must not turn an untouched phone into a legacy exceptions-only phone.
      if (defaults.revision === 0 && defaults.before === "watch" && !changes.some(change => change.row === defaults) && !unchanged) {
        changes.push({ row: defaults, next: { level: defaults.before, relay: defaults.previousRelay }, inherit: false });
      }
      // A failed password attempt must commit its lockout accounting.
      const proof = prove(widening);
      if (proof !== true) return proof;
      // Saving the choices already in force succeeds and writes nothing.
      if (unchanged) return true;
      for (const { row, next, inherit } of changes) {
        // Keep a deny-only tombstone on removal so no earlier revision can ever match again.
        const revision = row.revision - (row === defaults ? 0 : defaults.revision) + 1;
        const owner = row === defaults ? principal : inherit ? "inherit" : row.principal;
        db.prepare(`INSERT INTO terminal_grant VALUES (?,?,?,?,?,?)
          ON CONFLICT(device,project) DO UPDATE SET principal=excluded.principal, level=excluded.level,
          relay=excluded.relay, revision=excluded.revision`)
          .run(p.deviceId, row.project, owner, inherit ? "off" : next.level, inherit ? null : next.relay, revision);
        db.prepare("INSERT INTO terminal_audit VALUES (?,?,?,?,?,?,NULL,?)").run(p.accountName, p.deviceId,
          row.project, "grant", null, runtime.clock().getTime(),
          canonicalJson([row.before, row.previousRelay, next.level, next.relay, revision, inherit ? "inherit" : "set", ...source]));
      }
      // A project that can't be read right now (a moved or unmounted folder) isn't in `rows`. The away-from-home
      // switch covers it too, so it can't come back later with a route the person turned off.
      if (batch && edit.level !== "off") {
        const missed = db.prepare(`UPDATE terminal_grant SET relay=NULL, revision=revision+1
          WHERE device=? AND project<>? AND relay IS NOT NULL AND relay IS NOT ? RETURNING project, revision`)
          .all(p.deviceId, ALL_PROJECTS, edit.relay);
        for (const row of missed) db.prepare("INSERT INTO terminal_audit VALUES (?,?,?,?,?,?,NULL,?)").run(p.accountName, p.deviceId,
          String(row["project"]), "grant", null, runtime.clock().getTime(), canonicalJson(["relay cleared", Number(row["revision"]), ...source]));
      }
      return true;
    });
    if (saved === "pending") return;
    requireTerminal(saved);
    for (const check of [...listeners]) check();
  }

  function canWatch(a: Grant & { approvedRelay: string | null }, route: string | null) {
    return (a.level === "watch" || a.level === "control") &&
      (route === null || (route === a.approvedRelay && route === a.relay));
  }

  function read(p: PairedDevicePrincipal, route: string | null, id: string) {
    const a = project(p, id);
    requireTerminal(canWatch(a, route));
    return a;
  }

  function visible(p: PairedDevicePrincipal, route: string | null, t: TerminalSummary | null, ended = false) {
    requireTerminal(t && !t.agent && (ended || !t.endedAt));
    const a = read(p, route, projectId(t.repo));
    requireTerminal(t.repo === a.repo && admission.ownedBy(p.accountName, a.generation, null, t) &&
      (t.program === "shell" || store.sessionPolicyRefusal(t.program, null, "live terminals") === null));
    const from = t.task === null ? null : task(p, a.repo, t.task, t.run!);
    if (from) requireTerminal(host.matchesTaskRevision(t.id, from.revision));
    return { a, meta: { terminal: t.id, project: a.id, program: t.program, branch: t.branch, task: t.task, run: t.run,
      revision: from?.revision ?? null, taskTitle: from?.title ?? null, source: from?.source ?? null, startedAt: t.startedAt, control: a.level === "control" } };
  }

  function task(p: PairedDevicePrincipal, repo: string, task: string, run: number) {
    const found = actor.as(p, () => admission.takeOverOf(task, run));
    requireTerminal(typeof found !== "string" && found.repo === repo);
    return { task, run, revision: found.revision, title: found.family.current.title,
      source: found.run.headRevision === found.revision ? "result" : "starting" };
  }

  function list(p: PairedDevicePrincipal, route: string | null) {
    const c = context(p);
    const all = grant(p.deviceId, ALL_PROJECTS, c.principal, c.approvedRelay);
    let denied = !canWatch({ ...all, approvedRelay: c.approvedRelay }, route);
    const projects = actor.as(p, () => runtime.consoleProjects()).flatMap(repo => {
      try {
        const a = project(p, projectId(repo));
        if (!canWatch(a, route)) { denied = true; return []; }
        return [{ project: a.id, name: a.name, control: a.level === "control", start: a.level === "control" && a.mayStart, revision: a.revision }];
      } catch { return []; }
    });
    const terminals = host.list(p.accountName).flatMap(t => {
      try {
        const { meta } = visible(p, route, t);
        return [{ ...meta, ...(meta.control ? { occupied: host.writerState(t.id)?.identity != null } : {}) }];
      } catch { return []; }
    });
    return { projects, terminals, accessOff: !projects.length && denied };
  }

  function policy(p: PairedDevicePrincipal, repo: string | null) {
    const keys = listActiveAccountPasskeys(db, p.workspaceId, p.accountName, p.recoveryGeneration);
    return digest([PASSKEY_RP_ID, phoneApprovalPolicyOf(store, p.deviceId), passkeyRequiredForApprovals(store, repo),
      keys.map(k => [k.credentialId, k.publicKeySpki, k.userHandle])]);
  }

  function options(p: PairedDevicePrincipal, route: string | null = null) {
    const { defaults, rows } = review(p, route);
    return [defaults, ...rows];
  }
  return { project, read, change, visible, list, task, policy, subscribe, options, settingsContext };
}
export type TerminalAccess = ReturnType<typeof terminalAccess>;
