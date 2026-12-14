import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { canvasProjectId } from "../canvas-reads.js";
import { deviceActors } from "../engine-service.js";
import type { TerminalHost, TerminalSummary } from "../live-terminal.js";
import { ownerModeSetting } from "../owner-mode.js";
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

type Level = "off" | "watch" | "control";
export type GrantChange = {
  device: string; project: string; principal: string; revision: number;
  before: Level; previousRelay: string | null; level: Level; relay: string | null;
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
    const setting = db.prepare("SELECT enabled, hosted_relay FROM companion_access WHERE singleton=1").get();
    requireTerminal(setting?.["enabled"] === 1);
    const principal = digest([p.workspaceId, p.recoveryGeneration, p.accountName, account.generation, device.deviceId,
      device.phoneStaticPub.toString("hex"), device.createdAt]);
    return { principal, generation: account.generation, relay: setting["hosted_relay"] };
  }

  function project(p: PairedDevicePrincipal, id: string) {
    return actor.as(p, () => {
      const c = context(p);
      const repo = runtime.consoleProjects().find(r => projectId(r) === id);
      requireTerminal(repo && realpathSync(repo) === repo && runtime.visible(repo) && admission.projectAllowed(p.accountName, repo));
      const stat = statSync(repo, { bigint: true });
      requireTerminal(stat.isDirectory());
      const principal = digest([c.principal, id, String(stat.dev), String(stat.ino)]);
      const row = db.prepare("SELECT * FROM terminal_grant WHERE device=? AND project=?").get(p.deviceId, id);
      const current = row?.["principal"] === principal;
      const level = current ? row["level"] as Level : "off";
      const relay = current ? row["relay"] as string | null : null;
      const mode = ownerModeSetting(store, runtime.clock());
      return { repo, id, name: projectName(repo), principal, generation: c.generation, level, relay,
        approvedRelay: c.relay, revision: Number(row?.["revision"] ?? 0),
        mayStart: mode.mode === "fast" && mode.owner === p.accountName };
    });
  }

  // Called only from protected Mac settings. No phone route can write a grant.
  function change(p: PairedDevicePrincipal, edit: GrantChange, prove: (widening: boolean) => boolean) {
    const saved = store.transact(() => {
      const current = project(p, edit.project);
      requireTerminal(edit.device === p.deviceId && current.principal === edit.principal &&
        current.revision === edit.revision && current.level === edit.before && current.relay === edit.previousRelay);
      const rank = { off: 0, watch: 1, control: 2 };
      requireTerminal(Object.hasOwn(rank, edit.level) && (edit.relay === null ||
        (edit.level !== "off" && typeof edit.relay === "string" && edit.relay === current.approvedRelay)));
      const widening = rank[edit.level] > rank[current.level] || (edit.relay !== null && edit.relay !== current.relay);
      // A failed password attempt must commit its lockout accounting.
      if (!prove(widening)) return false;
      db.prepare(`INSERT INTO terminal_grant VALUES (?,?,?,?,?,?)
        ON CONFLICT(device,project) DO UPDATE SET principal=excluded.principal, level=excluded.level,
        relay=excluded.relay, revision=excluded.revision`)
        .run(p.deviceId, edit.project, current.principal, edit.level, edit.relay, current.revision + 1);
      db.prepare("INSERT INTO terminal_audit VALUES (?,?,?,?,?,?,NULL,?)").run(p.accountName, p.deviceId,
        edit.project, "grant", null, runtime.clock().getTime(), canonicalJson([current.level, current.relay, edit.level, edit.relay, current.revision + 1]));
      return true;
    });
    requireTerminal(saved);
    for (const check of [...listeners]) check();
  }

  function read(p: PairedDevicePrincipal, route: string | null, id: string) {
    const a = project(p, id);
    requireTerminal((a.level === "watch" || a.level === "control") && a.revision > 0 &&
      (route === null || (route === a.approvedRelay && route === a.relay)));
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
    context(p);
    const projects = actor.as(p, () => runtime.consoleProjects()).flatMap(repo => {
      try {
        const a = read(p, route, projectId(repo));
        return [{ project: a.id, name: a.name, control: a.level === "control", start: a.level === "control" && a.mayStart, revision: a.revision }];
      } catch { return []; }
    });
    const terminals = host.list(p.accountName).flatMap(t => {
      try {
        const { meta } = visible(p, route, t);
        return [{ ...meta, ...(meta.control ? { occupied: host.writerState(t.id)?.identity != null } : {}) }];
      } catch { return []; }
    });
    return { projects, terminals };
  }

  function policy(p: PairedDevicePrincipal, repo: string) {
    const keys = listActiveAccountPasskeys(db, p.workspaceId, p.accountName, p.recoveryGeneration);
    return digest([PASSKEY_RP_ID, phoneApprovalPolicyOf(store, p.deviceId), passkeyRequiredForApprovals(store, repo),
      keys.map(k => [k.credentialId, k.publicKeySpki, k.userHandle])]);
  }

  function options(p: PairedDevicePrincipal) {
    return actor.as(p, () => runtime.consoleProjects()).flatMap(repo => {
      try {
        const a = project(p, projectId(repo));
        return [{ project: a.id, name: a.name, principal: a.principal, revision: a.revision, before: a.level,
          previousRelay: a.relay, approvedRelay: typeof a.approvedRelay === "string" ? a.approvedRelay : null }];
      } catch { return []; }
    });
  }
  return { project, read, change, visible, list, task, policy, subscribe, options };
}
export type TerminalAccess = ReturnType<typeof terminalAccess>;
