import { join } from "node:path";
import { expect, vi } from "vitest";
import { fakePid } from "./fake-pid.js";
import { hostIdentityKey } from "../src/host-custody.js";
import * as hosts from "../src/run-host.js";
import * as gateway from "../src/invoke.js";
import { adoptStartupRunsForRepo } from "../src/operate.js";
import type { Store } from "../src/store.js";

/** One checkout. Keep the real admission, handoff, lease and settlement code. Stand in for the
 * detached processes at the gateway, recording every launch separately from host supervision. */
export function childHosts(store: Store, root: number, dir: string, now: Date) {
  const parent = store.getRun(root)!;
  const repo = store.refForId(parent.taskRef)!.repo!;
  const taskId = store.refForId(parent.taskRef)!.externalId;
  const live = new Set<number>();
  const launches: number[] = [];
  const stops: number[] = [];
  const held: string[] = [];
  let peak = 0;
  let replay: gateway.InvokeResult | undefined;
  let context: hosts.RunAdoptionContext | null = null;
  let restarting = false;
  const launch = (id: number) => {
    launches.push(id);
    live.add(fakePid(id));
    peak = Math.max(peak, live.size);
  };
  const invoke = gateway.invokeAgent;
  vi.spyOn(gateway, "invokeAgent").mockImplementation(async (s, id, spec, turn, opts) => {
    expect(opts.cwd).toBe(parent.worktree);
    if (opts.adoptHost) {
      if (id === root && replay) return replay;
      throw new gateway.RunHostHandedOff(id, dir);
    }
    launch(id);
    if (restarting) {
      live.delete(fakePid(id));
      return { kind: "refused", reason: "provider-protocol", providerVersion: null, diagnostic: null };
    }
    if (id !== root) throw new gateway.RunHostHandedOff(id, dir);
    if (opts.adoptionContext) context = { v: 1, ...opts.adoptionContext };
    replay = await invoke(s, id, spec, turn, opts);
    live.delete(fakePid(id));
    // The injected runner has no OS spawn callback. Supply the exited parent
    // witness that a real host records before handing off to its repair.
    store.recordRunProcess(id, fakePid(id), now, false);
    store.recordRunProcessExits(id, now);
    return replay;
  });
  const install = (child: number, mode: "alive" | "exited" | "crashed" | "unresolved" | "stop" | "closed", parentExited = !!replay) => {
    restarting = true;
    if (!live.has(fakePid(child))) launch(child);
    if (mode === "exited" || mode === "crashed") live.delete(fakePid(child));
    // A previous worker's planner catch closed this row before the host exited.
    if (mode === "closed") store.finishRun(child, { outcome: "failed", reason: "agent", now });
    const before = launches.length;
    const records = new Map<number, hosts.RunHostRecord>();
    for (const id of parentExited ? [root, child] : [child]) {
      const run = store.getRun(id)!;
      const record: hosts.RunHostRecord = {
        ...run, v: 1, runId: id, taskId, phase: run.role, pid: fakePid(id), started: "fixture",
        specDigest: "a".repeat(64), lastSeq: 0, hostDir: join(dir, String(id)), runtimeDist: dir,
        specPath: join(dir, "spec.json"), createdAt: now.toISOString(),
      };
      records.set(id, record);
      store.handle.prepare("INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)")
        .run(`run_launch:${id}`, JSON.stringify({ ...record, phase: "host-launch-started" }), now.toISOString());
      store.setServiceCursor(`host-reserved:${id}`, 1, now);
      if (id === root && !live.has(record.pid)) {
        store.setServiceCursor(`host-sealed:${id}:${hostIdentityKey(record)}`, 1, now);
        store.setServiceCursor(`host-quiescent:${id}`, 1, now);
      }
    }
    let inspections = 0;
    const exit = (r: hosts.RunHostRecord): hosts.RunHostExitRecord => ({
      v: 1, runId: r.runId, hostPid: r.pid, hostStarted: r.started, specDigest: r.specDigest, stopped: true,
      stoppedByPlane: true, sessionId: null, lastSeq: 1, egressCounts: null, finishedAt: now.toISOString(),
      error: null, code: 0, timedOut: false, notFound: false, stdout: "", stderr: "",
    });
    vi.spyOn(hosts, "readRunAdoptionContext").mockImplementation(path => path === records.get(root)?.hostDir ? context : null);
    vi.spyOn(hosts, "inspectRunHostAsync").mockImplementation(async (_, id) => {
      const record = records.get(id);
      if (!record) return { status: "no-host" };
      if (id === child) inspections++;
      if (id === child && mode === "crashed") return { status: "crashed", record, reason: "host crashed" };
      const spec: hosts.RunHostSpec = { ...record, file: process.execPath, args: [], env: {}, secretEnv: [], owner: parent.runner, transport: "plain" };
      return live.has(record.pid) ? { status: "alive", record, spec } : { status: "exited", record, spec, exit: exit(record) };
    });
    vi.spyOn(hosts, "superviseRunHost").mockImplementation(async (_, record, callbacks) => {
      if (mode === "unresolved") throw Error("Cannot confirm the host has stopped");
      if (live.has(record.pid) && callbacks?.shouldStopRun?.()) {
        stops.push(record.runId);
        if (mode === "stop") store.requestRunStop({ runId: root, taskRef: parent.taskRef, by: "alex", via: "cli" }, now);
        live.delete(record.pid);
      }
      if (live.has(record.pid)) return { kind: "handed-off", lastSeq: 0 };
      store.setServiceCursor(`host-sealed:${record.runId}:${hostIdentityKey(record)}`, 1, now);
      if (mode === "crashed") return { kind: "crashed", reason: "host crashed", lastSeq: 1 };
      return { kind: "exited", lastSeq: 1, exit: exit(record) };
    });
    const args: Parameters<typeof adoptStartupRunsForRepo>[1] = {
      runner: parent.runner, token: "tok-b1", repo, pool: dir, incarnation: "next", stateDir: dir, evidenceRoot: dir,
      clock: () => now, shouldStop: () => inspections >= 5 || launches.length > before + 4 || held.length >= 5,
      shouldHandoff: () => false, crashReplayRetryMs: 25,
      progress: line => { if (line.includes("remains held")) held.push(line); },
      hostProbe: { exists: pid => live.has(pid) ? "present" : "absent", start: () => "fixture" },
    };
    return { args, records, before, inspections: () => inspections };
  };
  const restart = async (child: number, mode: Parameters<typeof install>[1], parentExited = !!replay, failDuringLaunch = false) => {
    const { args, before, inspections } = install(child, mode, parentExited);
    if (failDuringLaunch) throw Error("agent transport lost");
    const adoption = await adoptStartupRunsForRepo(store, args);
    await Promise.all(adoption.tasks);
    expect.soft({ launches: launches.slice(before), live: live.size, peak, stops }).toEqual({
      launches: [], live: mode === "unresolved" ? 1 : 0, peak: 1, stops: ["alive", "stop", "closed"].includes(mode) ? [child] : [],
    });
    expect.soft(adoption.tasks).toHaveLength(1);
    expect.soft(store.refForId(parent.taskRef)).toMatchObject({ strikes: 0, planStrikes: 0 });
    if (mode === "unresolved") {
      expect(inspections()).toBeGreaterThanOrEqual(4);
      expect(held).toHaveLength(1);
      expect(store.getRun(root)?.outcome).toBeNull();
      expect(store.getRun(child)?.outcome).toBeNull();
      expect(store.currentLiveLease(parent.taskRef, now)).toBe(parent.leaseId);
    } else {
      expect(store.getRun(child)).toMatchObject({ outcome: "failed", reason: mode === "closed" ? "agent" : "interrupted" });
      if (mode === "stop") expect(store.stopOf(root), store.stopQuiescenceProblem(root) ?? undefined).toMatchObject({ settlement: "interrupted" });
    }
  };
  return { restart, install, live, launches, stops };
}

export function insertRepair(store: Store, parent: number) {
  return Number(store.handle.prepare("INSERT INTO run(task_ref,role,parent_run,lease_id,runner,provider,branch,worktree,started_at) SELECT task_ref,'repair',id,lease_id,runner,provider,branch,worktree,started_at FROM run WHERE id=?").run(parent).lastInsertRowid);
}
