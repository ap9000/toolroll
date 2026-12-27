import { randomUUID } from "node:crypto";
import { afterEach, vi } from "vitest";
import { openStore, type Store } from "../src/store.js";
import { addApprover, approve, propose, canonicalProfileJson, digestOf } from "../src/scope.js";
import { register } from "../src/runner.js";
import { acquire } from "../src/claim.js";
import * as native from "../src/computer-use/native.js";
import * as fence from "../src/agent-fence.js";
import { mintLaunch } from "../src/computer-use/service.js";
import type { ComputerUseTerm } from "../src/computer-use/term.js";

export const instanceSecret = "a".repeat(64);
const app = "com.figma.Desktop";
export const term: ComputerUseTerm = { v: 1, apps: [app], ops: ["view"] };
export const peer = { uid: 501, sessionId: "login", peerId: "mac", incarnation: "start" };
const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); vi.restoreAllMocks(); });

export function fixture(requested: ComputerUseTerm | null = term, beforeApproval?: (store: Store, repo: string) => void, policy: "current" | "legacy" = "legacy") {
  const store = openStore(":memory:"), now = new Date(), repo = "/project";
  closers.push(() => store.close());
  vi.spyOn(native, "connectedPeer").mockReturnValue(peer);
  vi.spyOn(native, "hasRetentionWriter").mockReturnValue(true);
  vi.spyOn(fence, "macosFenceAvailable").mockReturnValue(true);
  const db = store.handle;
  const who = addApprover(store, "alex", now);
  if (!who.ok) throw Error(who.reason);
  for (const phase of ["build","plan","review"] as const) store.setPhaseConfig("installation",phase,"codex","gpt-5-codex","alex",now);
  store.createTask({ id: "t", title: "Inspect a design" }, now);
  const ref = store.refFor("built-in","t").id;
  store.placeTask(ref,repo,{},now);
  store.setProjectNetwork(repo, { mode: "allowlist", hosts: [], loopback: "any" }, "alex", now);
  const file = (computerUse: ComputerUseTerm | null) => {
    const scope = propose(store, { taskId: "t", goal: "Inspect a design", touches: ["."], computerUse,
      acceptance: [{ id: "c1", statement: "Inspect the result", how: null, evidence: ["check"] }], now });
    const yes = approve(store, "t", "alex", now, scope.digest, who.token);
    if (!yes.ok) throw Error(yes.reason);
    return scope.digest;
  };
  beforeApproval?.(store, repo);
  let digest = file(requested);
  register(store, { name: "builder", host: "test", capacity: 1, repos: [repo], now, newToken: () => "tok" });
  const taken = acquire(store,ref,"builder",{ now, token: "tok", newLeaseId: () => "lease", ttlMs: 60_000 });
  if (!taken.ok) throw Error("No claim");
  const route = store.routeAuthorityFor(ref,"builder");
  if (!route?.ok) throw Error("No route");
  const runId = store.startRun({ taskRef: ref, leaseId: "lease", runner: "builder", branch: "b", worktree: "/work",
    provider: "codex", model: "gpt-5-codex", route: route.stamp, now });
  // Reproduce a running launch from before the upgrade for broker/consent safety tests.
  // No legacy approval can pass the current claim gate. Keep the real profile and route checks.
  if (policy === "legacy" && process.platform !== "win32") {
    const scope = store.getScope("t")!;
    const network = { mode: "allowlist" as const, loopback: "any" as const, hosts: [] };
    const profile = { ...scope.profile!, fencePolicy: 2 as const, network: { version: 1 as const, ...network } };
    const bytes = canonicalProfileJson(profile);
    const previous = digestOf(scope, profile, store.approvedRouteOf("t"));
    db.prepare("UPDATE task_scope SET profile_json=?,approved_profile_json=?,digest=?,approved_digest=? WHERE task_id='t'").run(bytes, bytes, previous, previous);
    db.prepare("UPDATE computer_use_term SET approved_digest=? WHERE task='t' AND approved_digest=?").run(previous, digest);
    db.prepare("UPDATE tool_seal SET approved_digest=? WHERE task='t' AND approved_digest=?").run(previous, digest);
    digest = previous;
    const live = store.projectNetwork.bind(store);
    vi.spyOn(store, "projectNetwork").mockImplementation(path => {
      const row = db.prepare("SELECT network_json FROM project_network WHERE repo=?").get(path);
      return row ? JSON.parse(String(row["network_json"])) : live(path);
    });
  }
  store.stampRun(runId, { scopeDigest: digest });
  db.exec(`INSERT INTO computer_use_project VALUES ('/project','alex','today');
    INSERT INTO computer_use_app VALUES ('com.figma.Desktop','alex','today');
    INSERT INTO computer_use_peer VALUES ('mac','pub','team','bundle','hash','alex','today',501,'login');
    INSERT INTO console_instance(id,secret,pid,port,build,socket,cu_socket,started_at)
      VALUES(1,'${instanceSecret}',1,4321,'test','0000000000000001.sock','0000000000000002.sock','start');`);
  const launch = { kind: "build" as const, runId, phase: "build", platform: "darwin" as const, fence: "macos-sandbox" as const, provider: "codex" as const };
  return { store, db, now, launch, ref, file, digest, repo };
}

export function active() {
  const f = fixture();
  let credential = "";
  const minted = mintLaunch(f.store, f.launch, async key => { credential = key; return "not connected"; }, f.now);
  if (!minted.allow) throw Error(minted.reason);
  void minted.call();
  const target = { launchId: minted.launchId, uid: 501, sessionId: "login", bundleId: app as typeof app, windowId: 7, codeRequirement: "team.figma", kind: "view" as const };
  const answer = { ...target, decisionId: randomUUID(), answeredBy: "alex", answeredVia: "mac" as const, windowTitleHash: "a".repeat(64), duration: "launch" as const };
  return { ...f, target, answer, minted, header: "Bearer " + credential };
}
