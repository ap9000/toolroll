import type { Store } from "../store.js";
import { macosFenceAvailable } from "../agent-fence.js";
import { readInstance } from "../console-instance.js";
import { toolRefusal } from "../policy.js";
import { approvalOf, scopeAuthorityOf } from "../scope.js";
import { taskArchived, taskCancelled } from "../task-archive.js";
import { issueImported, roadmapQuarantineOf } from "../task-source.js";
import { chatPermission, connectedPeer, hasRetentionWriter, type VerifiedPeer } from "./native.js";
import { readTerm, termDigest, termJson, type ComputerUseTerm } from "./term.js";

export type LaunchKey = { kind: "build"; runId: number } | { kind: "chat"; turnId: string };
export type Launch = LaunchKey & { phase: string; platform: string; fence: string; provider: string; app?: string };
type Evidence = {
  allow: true; person: string; repo: string; model: string; peer: VerifiedPeer;
  task: string | null; digest: string | null; thread: string | null; term: ComputerUseTerm;
};
type Denial = { allow: false; reason: string };
const deny = (reason: string): Denial => ({ allow: false, reason });

export function chatRecord(store: Store, turnId: string) {
  return store.handle.prepare(`SELECT t.status,t.stop_requested_at,t.thread_id,h.owner,h.repo,h.provider,h.model_id,
    h.archived_at,c.settled_at FROM direct_chat_turn t JOIN direct_chat_thread h ON h.id=t.thread_id
    JOIN direct_chat_custody c ON c.turn_id=t.id WHERE t.id=?`).get(turnId);
}

export function computerUseEligibility(store: Store, launch: Launch, now = new Date(), verified?: VerifiedPeer): Evidence | Denial {
  if (launch.platform !== "darwin" || launch.fence !== "macos-sandbox" || !macosFenceAvailable()) return deny("unfenced");
  if (launch.phase !== launch.kind) return deny("phase");
  let person: string, repo: string, model: string, term: ComputerUseTerm | null;
  let thread: string | null = null, task: string | null = null, digest: string | null = null;
  if (launch.kind === "build") {
    const run = store.getRun(launch.runId);
    if (!run || run.outcome !== null || run.finishedAt !== null) return deny("launch_ended");
    if (run.role !== "builder" || run.parentRun !== null || run.provider !== launch.provider || !run.model) return deny("phase");
    const route = store.runRoute(run.id);
    if (route?.phase !== "build" || route.provider !== run.provider || route.model !== run.model) return deny("phase");
    if (store.currentLiveLease(run.taskRef, now) !== run.leaseId) return deny("launch_ended");
    const ref = store.refById(run.taskRef);
    const taskRef = ref && store.lookupRef(ref.externalId);
    if (!ref?.repo || !taskRef || taskRef.id !== ref.id || taskRef.coordinatorCid !== null || store.flowCardByTask(ref.externalId)) return deny("phase");
    task = ref.externalId;
    repo = ref.repo;
    model = run.model;
    if (store.stopOf(run.id) || taskCancelled(store, task) || taskArchived(store, task)) return deny("task_stopped");
    if (roadmapQuarantineOf(store, task) || issueImported(store, task)) return deny("quarantined");
    if (store.taskSourceOf(task) || store.filedViaOf(task)?.startsWith("flow:")) return deny("phase");
    const scope = store.getScope(task);
    if (!scope || !scope.approvedBy || !approvalOf(scope).approved || run.scopeDigest !== scope.digest ||
        !scopeAuthorityOf(scope).ok || (scope.approvalBasis !== "password" && scope.approvalBasis !== "chat")) return deny("approval_changed");
    person = scope.approvedBy;
    digest = scope.digest;
    const seal = store.toolSealFor(task, digest);
    if (seal === null) return deny("legacy_seal");
    const entries = seal.filter(entry => entry.name === "computer-use");
    if (!entries.length || !scope.computerUse) return deny("term_missing");
    term = readTerm(store.handle.prepare("SELECT terms_json FROM computer_use_term WHERE task=? AND approved_digest=?").get(task, digest)?.["terms_json"]);
    if (!term || entries.length !== 1 || termDigest(term) !== entries[0]!.digest || termJson(scope.computerUse) !== termJson(term)) return deny("term_mismatch");
    if (scope.approvedProfileJson !== scope.profileJson || scope.approvedRouteJson !== scope.proposedRouteJson ||
        scope.approvedChainJson !== scope.proposedChainJson) return deny("approval_changed");
    if (scope.approvedProfile?.network?.mode !== "allowlist") return deny("network_open");
  } else {
    const turn = chatRecord(store, launch.turnId);
    if (!turn || turn["status"] !== "running" || turn["settled_at"] !== null || turn["archived_at"] !== null) return deny("launch_ended");
    if (turn["stop_requested_at"] !== null) return deny("turn_stopped");
    if (turn["provider"] !== launch.provider) return deny("phase");
    thread = String(turn["thread_id"]);
    person = String(turn["owner"]);
    repo = String(turn["repo"]);
    model = String(turn["model_id"]);
    term = chatPermission(store, thread);
    if (!term) return deny("chat_disabled");
  }
  if (toolRefusal(store.orgPolicy(), "computer-use") !== null) return deny("policy");
  const account = store.accountOf(person);
  if (!account || account.revokedAt !== null || account.role !== "approver" || !store.accountCanAccess(person, repo)) return deny("access_revoked");
  if (store.projectNetwork(repo).mode !== "allowlist") return deny("network_open");
  if (!store.handle.prepare("SELECT 1 FROM computer_use_project WHERE repo=?").get(repo)) return deny("project_disabled");
  if ((launch.app !== undefined && !term.apps.some(id => id === launch.app)) ||
      term.apps.some(id => !store.handle.prepare("SELECT 1 FROM computer_use_app WHERE bundle_id=?").get(id))) return deny("app_removed");
  if (!["claude","codex","openrouter"].includes(launch.provider) || !hasRetentionWriter(launch.provider)) return deny("retention_unsupported");
  const peer = verified ?? connectedPeer(store), instance = readInstance(store);
  if (!peer || !instance?.cuSocket || instance.startedAt !== peer.incarnation) return deny("not_connected");
  const registration = store.handle.prepare("SELECT registered_by FROM computer_use_peer WHERE id=? AND uid=? AND session_id=?")
    .get(peer.peerId, peer.uid, peer.sessionId);
  if (!Number.isSafeInteger(peer.uid) || peer.uid < 0 || !peer.sessionId || !registration) return deny("session_mismatch");
  if (registration["registered_by"] !== person) return deny("access_revoked");
  return { allow: true, person, repo, model, term, peer, task, digest, thread };
}
