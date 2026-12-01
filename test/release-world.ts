/**
 * The scripted release world (release.ts): GitHub, npm, the tap and the installed Toolroll, with every change it was
 * asked to make, and the same world with a release authority. Shared by the coordinator's tests (release.slow.test.ts)
 * and the self-healing ones (release-heal.test.ts).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateTaskId, REQUIRED_PR_CHECKS, REQUIRED_PR_CHECKS_WORKFLOW, RELEASE_TAG_CHECKS, runRelease, type CheckRun, type GateState, type HomebrewState, type MainProtection, type ReleaseAdapters } from "../src/release.js";

export const SHA = "a".repeat(40), MERGE = "b".repeat(40), TREE = "c".repeat(40), OTHER = "d".repeat(40);
export const OLD = "/state/staged-upgrades/browser-old/runtime/node_modules/toolroll/dist";
export const NEW = "/state/staged-upgrades/browser-new/runtime/node_modules/toolroll/dist";
export const DIGEST = "scope-digest-1", RECEIPT = "receipt-1";
export const T0 = Date.parse("2026-10-08T09:00:00.000Z");
// GitHub's workflow-run path of each job: a required check counts only from ci.yml (codex round 1, inherited CI limitation).
export const passing = (names: readonly string[]): CheckRun[] => names.map(name => ({ name, status: "completed", conclusion: "success", workflowPath: (REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[name] ?? ".github/workflows/ci.yml" }));
/** The tag's checks, from publish.yml. */
export const tagPassing = (names: readonly string[]): CheckRun[] => names.map(name => ({ name, status: "completed", conclusion: "success", workflowPath: ".github/workflows/publish.yml" }));
export const MUTATIONS = ["fileGate", "complete", "deploy", "merge", "deleteBranch", "createTag", "propose", "brewMerge"] as const;
export type Mutation = typeof MUTATIONS[number];

const freshState = () => ({
  now: T0,
  step: "",
  branchHead: SHA as string | null,
  main: "e".repeat(40),
  mainReads: 0,
  mainAt: null as ((read: number) => string | null) | null,
  upToDate: true as boolean | null,
  /** Main's protection as GitHub answers it; derived from `upToDate` unless a test sets it. */
  protection: undefined as MainProtection | null | undefined,
  /** main gained a commit the branch doesn't have. */
  mainMoved: false,
  pr: { number: 170, state: "open" as "open" | "closed" | "merged", head: SHA, base: "main", mergeCommit: null as string | null },
  trees: new Map<string, string>([[SHA, TREE]]),
  files: new Map<string, string>([["package.json", JSON.stringify({ name: "toolroll", version: "0.9.52" })], ["CHANGELOG.md", "# Changelog\n\n## 0.9.52 — 2026-10-08\n\n- One-command release.\n"]]),
  gate: { exists: false, candidate: null, scopeDigest: null, approval: null, result: null, failed: null, completion: null } as GateState,
  /** The one release task this world holds. */
  gateId: null as string | null,
  /** Whether pre-deploy CI reads see `checks` as set. Off: the gate and deploy see green, so tests of failures
   * after deployment keep that timing. Automatic seals always see the stored checks. */
  gateSeesChecks: false,
  checks: new Map<string, CheckRun[]>([[SHA, passing(REQUIRED_PR_CHECKS)], [`brew:${OTHER}`, passing(["brew test"]).map(run => ({ ...run, app: "github-actions" }))]]),
  installed: { services: [OLD], clis: [{ name: "toolroll", runtime: OLD as string | null }, { name: "standing-orders", runtime: OLD as string | null }] },
  /** Where each CLI name's link points, and whether moving them fails its check. */
  links: new Map<string, string | null>([["/usr/local/bin/toolroll", `${OLD}/bin.js`], ["/usr/local/bin/standing-orders", `${OLD}/bin.js`]]),
  linkFails: false,
  commits: new Map([[OLD, OTHER], [NEW, SHA]]),
  running: 0,
  tags: new Map<string, string>(),
  published: false,
  released: false,
  brew: { kind: "missing" } as HomebrewState,
  brewChecked: true,
  brewStatuses: [] as CheckRun[],
  /** What the adapter's check of the change at its exact head says (its own branch, npm's tarball and sha256). */
  brewVerified: { ok: true } as { ok: true } | { ok: false; why: string },
  /** Whether GitHub's check history reads whole (fewer than 1000 suites). */
  ciComplete: true,
  calls: [] as string[],
  said: [] as string[],
});
/** What a person or the worker does while the release waits: applied on each sleep. */
type WorldState = ReturnType<typeof freshState> & { onSleep: ((state: WorldState) => void)[] };

/** A scripted world: GitHub, npm, the tap and the installed Toolroll, with every change it was asked to make. */
export function world(options: { crashAfter?: Mutation } = {}) {
  let crash = options.crashAfter;
  const s: WorldState = { ...freshState(), onSleep: [] };
  /** A change lands, and then (once, when asked) the process dies before hearing back. */
  const landed = (name: Mutation) => {
    s.calls.push(name);
    if (crash === name) { crash = undefined; throw new Error(`lost the answer to ${name}`); }
  };
  const person = (state: typeof s) => {
    if (state.gate.exists && state.gate.approval === null) state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
    else if (state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2757, head: state.gate.candidate, check: "passed", level: "full", receipt: RECEIPT, worktree: "/worktrees/release" };
  };
  s.onSleep.push(person);
  const adapters: ReleaseAdapters = {
    now: () => new Date(s.now),
    sleep: async ms => { s.now += ms; for (const step of s.onSleep) step(s); },
    say: line => { s.said.push(line); if (line.startsWith("• ")) s.step = line.slice(2); },
    repo: {
      github: async () => "ap9000/toolroll",
      sync: async () => {},
      remoteHead: async () => s.branchHead,
      deleteBranch: async (_branch, head) => {
        if (s.branchHead === null) return;
        if (s.branchHead !== head) throw new Error("branch moved; not deleted");
        s.branchHead = null;
        landed("deleteBranch");
      },
      tree: async sha => { const tree = s.trees.get(sha); if (tree === undefined) throw new Error(`no ${sha}`); return tree; },
      fileAt: async (_sha, path) => s.files.get(path) ?? null,
    },
    toolroll: {
      installed: async () => structuredClone(s.installed),
      runtimeCommit: async runtime => s.commits.get(runtime) ?? null,
      gate: async id => (id === s.gateId ? structuredClone(s.gate) : { exists: false, candidate: null, scopeDigest: null, approval: null, result: null, failed: null, completion: null }),
      fileGate: async input => {
        s.gateId = input.taskId;
        s.gate = { exists: true, candidate: input.candidate, scopeDigest: DIGEST, approval: null, result: null, failed: null, completion: null };
        landed("fileGate");
        return { scopeDigest: DIGEST };
      },
      complete: async (_task, receipt) => { s.gate.completion = { actor: "lead:alex", at: new Date(s.now).toISOString(), digest: receipt }; landed("complete"); return { ok: true }; },
      busy: async () => ({ running: s.running, tasks: [] }),
      recoverDeploy: async () => ({ ok: true }),
      deploymentIdle: async () => true,
      deploy: async () => {
        // The deployer stamps the runtime with the commit the passing build recorded (deploy-browser.mjs).
        s.commits.set(NEW, s.gate.result?.head ?? s.gate.candidate!);
        // The deployer swaps the service; the CLI names are the release's link step.
        s.installed = { ...s.installed, services: [NEW] };
        landed("deploy");
        return { ok: true, runtime: NEW };
      },
      cliLinks: async () => [...s.links].map(([path, before]) => ({ name: path.split("/").at(-1)!, path, before })),
      switchLinks: async (links, bin) => {
        s.calls.push("switchLinks");
        for (const link of links) s.links.set(link.path, bin);
        if (s.linkFails) { for (const link of links) s.links.set(link.path, link.before); throw new Error("standing-orders does not answer as the released build"); }
        s.installed = { ...s.installed, clis: s.installed.clis.map(one => ({ ...one, runtime: bin.replace(/\/bin\.js$/, "") })) };
      },
    },
    github: {
      authenticated: async () => true,
      // main as GitHub's API answers it, and its comparison; a branch behind main once main moved.
      mainHead: async () => { s.mainReads++; return s.mainAt?.(s.mainReads) ?? s.main; },
      contains: async (_repo, _sha, ancestor) => ancestor === s.main && !s.mainMoved,
      upToDateRequired: async () => s.protection !== undefined ? s.protection
        : s.upToDate === null ? null : { effective: s.upToDate, missing: s.upToDate ? [] : ["classic protection: \"Require branches to be up to date before merging\" is off"], notYetRequired: [] },
      complete: async () => s.ciComplete,
      pullRequest: async () => ({ ...s.pr }),
      // As the real adapter answers: every attempt, with its id, app, check suite and commit (a test's own fields win).
      checks: async (repo, sha) => (!s.gateSeesChecks && repo !== "ap9000/homebrew-toolroll" && (s.step === "gate" || (s.step === "deploy" && s.gate.approval?.basis !== "auto-green")) && sha !== MERGE ? passing(REQUIRED_PR_CHECKS)
        : structuredClone(s.checks.get(`${repo === "ap9000/homebrew-toolroll" ? "brew:" : ""}${sha}`) ?? [])).map((run, i) => ({ id: i + 1, app: "github-actions", suite: 1, head: sha, workflowPath: (REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[run.name] ?? ".github/workflows/ci.yml", ...run })),
      merge: async (_repo, _pr, head) => {
        if (head !== s.pr.head) throw new Error("Head branch was modified");
        s.pr = { ...s.pr, state: "merged", mergeCommit: MERGE };
        s.trees.set(MERGE, s.trees.get(MERGE) ?? TREE);
        landed("merge");
        return MERGE;
      },
      tag: async (_repo, tag) => s.tags.get(tag) ?? null,
      createTag: async (_repo, tag, sha) => {
        s.tags.set(tag, sha);
        s.published = true; s.released = true;
        s.checks.set(sha, tagPassing(RELEASE_TAG_CHECKS));
        landed("createTag");
      },
      release: async () => s.released,
    },
    registry: { published: async () => s.published },
    homebrew: {
      repo: "ap9000/homebrew-toolroll",
      checked: async () => s.brewChecked,
      statuses: async () => structuredClone(s.brewStatuses),
      state: async () => structuredClone(s.brew),
      propose: async () => { s.brew = { kind: "proposed", pr: 12, head: OTHER }; landed("propose"); return { pr: 12, head: OTHER }; },
      verified: async () => structuredClone(s.brewVerified),
      merge: async () => { s.brew = { kind: "current" }; landed("brewMerge"); },
    },
  };
  return { s, adapters };
}

export type World = ReturnType<typeof world>["s"];
export const stateDir = () => mkdtempSync(join(tmpdir(), "so-release-"));
export const options = (dir: string, extra: Partial<Parameters<typeof runRelease>[0]> = {}) => ({ branch: "toolroll/simplify-release", checkout: "/rv", stateDir: dir, pollMs: 15_000, ...extra });

export const NEXT = "f".repeat(40), TREE2 = "9".repeat(40), DIGEST2 = "scope-digest-2";

/** The world with a release authority: a person's yes to the gate opens it, a carry moves its tip to a new task whose
 * scope is sealed `carried`, and the store's deploy and merge reservations, lease and operations are scripted. */
export function releaseWorld(options: { carryRefused?: string; crashAfter?: Mutation } = {}) {
  const w = world(options.crashAfter === undefined ? {} : { crashAfter: options.crashAfter });
  const { s, adapters } = w;
  const rel = {
    id: 1, generation: 1, state: "open", tipSha: SHA, tipTask: "", tasks: new Set<string>(), landed: [] as { sha: string; files: { path: string; added: number; deleted: number }[] }[],
    epoch: 0, owner: null as string | null, owners: [] as string[], approvalsNeeded: [] as string[],
    ops: new Map<string, { id: string; kind: "deploy" | "merge"; state: "reserved" | "running" | "succeeded" | "failed" | "unknown"; candidate: string; externalRef: string | null; reservedAt: string;
      direct?: boolean; issuerGone?: boolean; stage?: string | null }>(),
    /** What deploymentIdle answers for a direct deploy's recovery. */
    deploymentIdle: true,
    /** Override what the live predicate says. */
    live: null as null | ((taskId: string, action: string) => { applies: boolean; ok: boolean; why: string | null }),
    /** Override what authority() answers. */
    view: null as null | ((taskId: string) => unknown),
    carries: [] as string[], merges: [] as (string | undefined)[], finished: [] as string[],
  };
  const approvedTask = () => s.gate.approval !== null && s.gate.approval.basis === "password";
  adapters.github.merge = async (_repo, _pr, head, message) => {
    if (head !== s.pr.head) throw new Error("Head branch was modified");
    s.pr = { ...s.pr, state: "merged", mergeCommit: MERGE };
    s.trees.set(MERGE, s.trees.get(head)!);
    s.calls.push("merge");
    rel.merges.push(message);
    return MERGE;
  };
  adapters.release = {
    async authority(taskId) {
      if (rel.view !== null) return rel.view(taskId) as never;
      if (!rel.tasks.has(taskId) && !(taskId === s.gateId && approvedTask())) return null;
      if (rel.tipTask === "") { rel.tipTask = taskId; rel.tasks.add(taskId); }
      return { id: rel.id, generation: rel.generation, state: rel.state, tipSha: rel.tipSha, tipTask: rel.tipTask, version: "0.9.52", pr: 170, landed: [...rel.landed] };
    },
    async live(taskId, action) {
      if (rel.live !== null) return rel.live(taskId, action);
      if (!rel.tasks.has(taskId)) return { applies: false, ok: false, why: null };
      const states: Record<string, string[]> = { dispatch: ["open"], complete: ["open"], deploy: ["open", "deploying"], merge: ["deploying", "merge-reserved"] };
      if (rel.state === "revoked") return { applies: true, ok: false, why: "alex stopped carrying commits for this release" };
      if (rel.tipTask !== taskId) return { applies: true, ok: false, why: "this is not the release's current commit" };
      if (!states[action]!.includes(rel.state)) return { applies: true, ok: false, why: `the release is ${rel.state}` };
      return { applies: true, ok: true, why: null };
    },
    async lease(_id, owner) { rel.owners.push(owner); if (rel.owner !== owner) { rel.epoch += 1; rel.owner = owner; } return { ok: true, epoch: rel.epoch }; },
    async renew(_id, owner, epoch) { return rel.owner === owner && rel.epoch === epoch; },
    async carry(_id, to) {
      rel.carries.push(to);
      if (options.carryRefused !== undefined) return { ok: false, message: options.carryRefused };
      const task = gateTaskId("0.9.52", to);
      rel.tasks.add(task); rel.tipTask = task; rel.tipSha = to;
      rel.landed.push({ sha: to, files: [{ path: "src/a.test.ts", added: 3, deleted: 1 }] });
      s.gateId = task;
      s.gate = { exists: true, candidate: to, scopeDigest: DIGEST2, approval: { by: "alex", at: new Date(s.now).toISOString(), digest: DIGEST2, basis: "carried", role: "approver", active: true }, result: null, failed: null, completion: null };
      return { ok: true, taskId: task };
    },
    async reserve(input) {
      if (input.epoch !== rel.epoch) return { ok: false, why: "This coordinator no longer holds the release's lease." };
      if (input.taskId !== rel.tipTask) return { ok: false, why: "not the release's current commit" };
      const next = input.kind === "deploy" ? (rel.state === "open" || rel.state === "deploying" ? "deploying" : null) : (rel.state === "deploying" ? "merge-reserved" : null);
      if (next === null) return { ok: false, why: `The release is ${rel.state}, so it can't ${input.kind}.` };
      rel.state = next;
      const id = `${input.kind}-${rel.ops.size + 1}`;
      rel.ops.set(id, { id, kind: input.kind, state: "reserved", candidate: input.candidate, externalRef: null, reservedAt: new Date(s.now).toISOString() });
      return { ok: true, operation: id };
    },
    async start(id, epoch) { const op = rel.ops.get(id)!; if (op.state !== "reserved" || epoch !== rel.epoch) return false; op.state = "running"; return true; },
    async needsApproval(_id, reason, epoch) { if (epoch !== rel.epoch || rel.state === "merge-reserved") return false; rel.approvalsNeeded.push(reason); rel.state = "revoked"; return true; },
    async finish(id, outcome, facts, epoch) {
      if (epoch !== rel.epoch) return false;
      const op = rel.ops.get(id)!; op.state = outcome; op.externalRef = facts.externalRef ?? op.externalRef; rel.finished.push(`${id}:${outcome}`);
      if (op.kind === "merge" && outcome === "succeeded") rel.state = "merged";
      if (op.kind === "merge" && outcome === "failed") rel.state = "deploying";
      return true;
    },
    async operations() { return [...rel.ops.values()].map(op => ({ direct: false, issuerGone: true, stage: null, ...op })); },
  };
  return { ...w, rel };
}

/** Move the branch and its pull request to `head` (a test-only commit with its own tree and passing checks). */
export const moveTo = (s: ReturnType<typeof world>["s"], head: string) => {
  s.branchHead = head;
  s.pr = { ...s.pr, head };
  s.trees.set(head, TREE2);
  s.checks.set(head, passing(REQUIRED_PR_CHECKS));
};
