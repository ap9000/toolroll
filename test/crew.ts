import type { PairedDevicePrincipal } from "../src/companion/daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "../src/companion/store.js";
import { verifyApproverStanding } from "../src/principal.js";
import { approve, propose } from "../src/scope.js";
import type { Store } from "../src/store.js";
import type { SubscriptionLeadRunner } from "../src/subscription-chat.js";

export function crewThread(store: Store, repos: string[], now: Date) {
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, repos, "personal");
  if (!standing.ok) throw Error(standing.reason);
  return store.openLeadThread("alex", standing.who, now).thread.id;
}

export function crewSweep(store: Store, repo: string, tasks: string[], now: Date) {
  const thread = crewThread(store, [repo], now);
  const sweep = store.createSweep({ thread, owner: "alex", repo, title: "Search", brief: "Search and results", proposal: null, maxParallel: 2 }, now);
  tasks.forEach((task, i) => store.addSweepTask(sweep, task, i + 1, task));
  return { thread, sweep };
}

/** This account's own paired iPhone. */
export function crewPhone(store: Store, accountName: string, now: Date): PairedDevicePrincipal {
  loadOrCreateCompanionHostKeys(store.handle, now);
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity(), deviceId = "phone";
  savePendingDevice(store.handle, { deviceId, accountName, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration, accountGeneration: store.accountOf(accountName)!.generation, createdAt: now.toISOString() });
  if (activatePendingDevice(store, deviceId, now) !== "activated") throw Error("pairing");
  return { kind: "paired-device", deviceId, accountName, workspaceId, recoveryGeneration, requestFromThisComputer: false };
}

/** Makes this task part of a release that is still open. */
export function anchorRelease(store: Store, repo: string, task: string, now: Date) {
  store.handle.prepare(`INSERT INTO release_authority (repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task,
    policy_json, policy_digest, verify_command, verify_digest, access_digest, state, expires_at, created_at) VALUES (?,1,'1.0.0',1,'b','main',?,'d','s','s','s',?,'{}','p',1,'v','a','open',?,?)`)
    .run(repo, task, task, now.toISOString(), now.toISOString());
}

/** A running builder under its own approved plan, as a job's agent. */
export function crewRun(store: Store, repo: string, id: string, provider: "claude" | "codex", token: string, now: Date) {
  for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, provider, "default", "ops", now);
  store.createTask({ id, title: id }, now);
  const ref = store.lookupRef(id)!.id;
  store.placeTask(ref, repo, {}, now);
  propose(store, { taskId: id, goal: "Do the work", touches: ["src/"], acceptance: [{ id: "c1", statement: "It works", how: null, evidence: ["manual-review"] }], now });
  const approved = approve(store, id, "alex", now, store.getScope(id)!.digest, token), route = store.routeAuthorityFor(ref, "builder");
  if (!approved.ok || !route?.ok) throw Error("fixture");
  store.handle.prepare("INSERT INTO claim (task_ref,runner,lease_id,lease_generation,acquired_at,heartbeat_at,expires_at) VALUES (?,'local',?,1,?,?,?)")
    .run(ref, "lease-" + id, now.toISOString(), now.toISOString(), new Date(now.getTime() + 600_000).toISOString());
  return store.startRun({ taskRef: ref, leaseId: "lease-" + id, runner: "local", branch: "so/" + id, worktree: "/pool/" + id, route: route.stamp, now });
}

export type Call = [name: string, args: Record<string, unknown>];
/** The Lead's model: it loads the tools, makes these calls one at a time, then answers. */
export const leadScript = (calls: Call[]): SubscriptionLeadRunner => stepScript([["find_tools", { query: "propose_steer, propose_task_action" }], ...calls]);
/** The same without loading a tool first: a step for one task has its own. */
export function stepScript(calls: Call[]): SubscriptionLeadRunner {
  const steps: Call[] = [...calls];
  return async () => {
    const next = steps.shift();
    return { ok: true, answer: { text: next ? "" : "Done.", calls: next ? [{ id: `c${steps.length}`, name: next[0], args: next[1] }] : [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
  };
}

export function queryPlans(store: Store, tables: RegExp) {
  const db = store.handle, prepare = db.prepare.bind(db), original = Object.getOwnPropertyDescriptor(db, "prepare"), asked = new Set<string>();
  db.prepare = sql => { asked.add(sql); return prepare(sql); };
  return () => {
    if (original) Object.defineProperty(db, "prepare", original);
    else Reflect.deleteProperty(db, "prepare");
    return [...asked].filter(sql => /^\s*(SELECT|WITH)/i.test(sql) && tables.test(sql)).map(sql => ({
      sql, plan: prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row["detail"])) }));
  };
}

/** Every query `run` makes on these tables, as SQLite would run it: none may read a whole table or a whole crew chat. */
export function wideReads(store: Store, tables: RegExp, run: () => unknown): string[] {
  const finish = queryPlans(store, tables);
  let reads;
  try { run(); } finally { reads = finish(); }
  return reads.flatMap(one => one.plan)
    .filter(line => /^SCAN (?!json_each|CONSTANT|\()/.test(line) || /crew_post|^SEARCH p /.test(line) && line.endsWith("(board_id=?)"));
}
