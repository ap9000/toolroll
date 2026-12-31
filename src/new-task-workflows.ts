import { savedSetups, setupDefaults, setupKey as key, startJobChat } from "./task-setup.js";
import type { TaskSetup } from "./contracts/task-setup.js";
import { createHash, randomUUID } from "node:crypto";
import { EngineError } from "./engine-error.js";
import { flowDefinitionOf, recentPresetFlow, startPresetWorkflow } from "./flow-engine.js";
import { reachableWithout } from "./flow-reach.js";
import { reproveApprover, type VerifiedApprover } from "./principal.js";
import type { FlowRow, Store } from "./store.js";
import { WORKFLOW_PRESETS, approvalWarning, workflowPresetOf, workflowPresetSummaries } from "./workflow-presets.js";
import { unsafeOnPhone } from "./workflow-secrets.js";
import { phoneDrawing } from "./workflow-edit.js";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const defaults = ["single", ...WORKFLOW_PRESETS.map(p => p.id)];
const saved = /^saved-([1-9]\d{0,15})$/;
const limit = 32;
const unavailable = "A saved workflow is unavailable in this project.";
const changed = "This workflow changed. Reload and choose again.";
const stale = "New task changed. Reload before saving.";
type Choice = { setup?: TaskSetup; setupFrom?: string; id: string; workflow?: string; name: string; summary: string; start?: string; warning?: string; problem?: string };

function access(store: Store, who: VerifiedApprover, repo: string) {
  if (!reproveApprover(store, who).ok || !who.repos.includes(repo) || !store.accountCanAccess(who.name, repo))
    throw new EngineError("not_found", "Choose an available project.");
  return store.isInstanceOperator(who.name) && !store.isDemo();
}

function setting(store: Store, actor: string, repo: string) {
  const read = (scope: string | null) => {
    const raw = store.installationFact(key(actor, scope));
    if (!raw) return { ids: [] as string[], raw };
    const { ids } = JSON.parse(raw);
    if (!Array.isArray(ids) || ids.length > limit || ids.some(id => !defaults.includes(id) && !saved.test(id)) || new Set(ids).size !== ids.length)
      throw new EngineError("invalid", "Couldn’t read the New task setting.");
    return { ids: ids as string[], raw };
  };
  const all = read(null), project = read(repo);
  return { all: all.ids, project: project.ids, digest: hash([actor, repo, all.raw, project.raw]) };
}

type Resolved = { flow: FlowRow | null; terms?: unknown };
function choice(store: Store, who: VerifiedApprover, repo: string, id: string, result?: Resolved): Choice {
  if (id === "single") return { id, name: "Single task", summary: "", start: id };
  const bind = (...version: unknown[]) => id + "@" + hash([who.name, who.generation, repo, id, ...version]);
  const preset = WORKFLOW_PRESETS.find(p => p.id === id);
  if (preset) {
    const summary = preset.steps.map(step => step.skillName === "mock-abc" ? "options" :
      step.title === "Grill Me" ? "questions for you" : step.title.toLowerCase()).join(", ");
    const { copy, unchanged } = recentPresetFlow(store, repo, preset);
    const flow = unchanged && copy?.owner === who.name ? copy : null;
    if (result) result.flow = flow;
    return { id, name: preset.name, summary, start: bind(preset.definition, flow?.id), ...(flow && { workflow: String(flow.id) }) };
  }
  const missing = { id, name: "Unavailable workflow", summary: "", problem: unavailable };
  const number = Number(saved.exec(id)?.[1]);
  const flow = Number.isSafeInteger(number) && store.getFlow(number);
  if (!flow || flow.repo !== repo || flow.state !== "active" || unsafeOnPhone([flow.name, flow.owner])) return missing;
  const definition = flowDefinitionOf(flow);
  if (!definition || definition.dynamic || definition.stages.some(s => s.repo && (!who.repos.includes(s.repo) || !store.accountCanAccess(who.name, s.repo)))) return missing;
  const name = ["Single task", ...WORKFLOW_PRESETS.map(p => p.name)].includes(flow.name) ? flow.name + " #" + number : flow.name;
  const reject = (problem: string) => ({ id, name, summary: "", problem });
  const first = definition.stages.find(s => s.id === definition.start);
  if (!first || first.kind === "done") return reject("This workflow has no starting step.");
  const reachable = reachableWithout(definition.stages, definition.start, () => false);
  const stages = [...reachable].map(step => definition.stages.find(s => s.id === step)!);
  if (first.kind === "pull-request") return reject("This workflow needs a build result first.");
  if (stages.some(s => /\{\{\s*card\.source\s*\}\}/.test(JSON.stringify(s))))
    return reject("This workflow needs a source link.");
  const triggers = store.handle.prepare("SELECT kind,state FROM flow_trigger WHERE flow=? LIMIT 17").all(number);
  if (triggers.some(t => t.state !== "removed" && t.kind === "button")) return reject("Start this workflow with its own questions.");
  if (triggers.length > 16) return reject("Review the starts in Workflows first.");
  try {
    const { exact } = phoneDrawing(store, who, { repo, template: undefined, flow, definition,
      owner: flow.owner, revision: flow.revision, name: flow.name }, true);
    if (result) { result.flow = flow; result.terms = exact; }
    const titles = stages.filter(s => s.kind !== "done").map(s => s.title);
    const steps = titles.join(", ");
    const warning = approvalWarning(definition);
    return { id, name, summary: steps.length > 200 ? steps.slice(0, 199) + "…" : steps,
      ...(warning && { warning }),
      start: bind(flow.createdAt, flow.revision, flow.name, flow.owner, exact) };
  } catch { return unsafeOnPhone(definition) ? missing : reject("Review this workflow in Workflows first."); }
}

export function legacyWorkflowPresets(store: Store, who: VerifiedApprover, repo: string) {
  if (!repo || !who.repos.includes(repo)) return workflowPresetSummaries();
  access(store, who, repo);
  return workflowPresetSummaries(WORKFLOW_PRESETS.flatMap(preset => {
    const { copy } = recentPresetFlow(store, repo, preset);
    if (!copy || !choice(store, who, repo, "saved-" + copy.id).start) return [];
    return [{ id: copy.id, name: copy.name, definition: flowDefinitionOf(copy) }];
  }));
}

export function newTaskWorkflows(store: Store, who: VerifiedApprover, repo: string, before: unknown = Number.MAX_SAFE_INTEGER) {
  const canChange = access(store, who, repo);
  if (typeof before !== "number" || !Number.isSafeInteger(before) || before <= 0) throw new EngineError("invalid_params", "Reload workflows.");
  const state = setting(store, who.name, repo);
  // The primary key is the only index on flow. Bound even the work spent passing over other projects.
  const rows = store.handle.prepare("SELECT id, repo, state FROM flow WHERE id < ? ORDER BY id DESC LIMIT 101").all(before);
  const page = rows.slice(0, 100).filter(row => row.repo === repo && row.state === "active").slice(0, 20);
  const next = page.length === 20 ? page.at(-1)?.id : rows.length > 100 ? rows[99]?.id : undefined;
  const ids = new Set([...defaults, ...state.all, ...state.project, ...page.map(row => "saved-" + row.id)]);
  const choices = [...ids].map(id => choice(store, who, repo, id));
  // Preserve customized presets in the original row only. Explicit settings always distinguish the two.
  const original = defaults.map((id, i) => {
    const preset = workflowPresetOf(id);
    if (!preset || choices[i]?.workflow || state.all.length || state.project.length) return id;
    const { copy: own } = recentPresetFlow(store, repo, preset);
    if (!own) return id;
    const savedId = "saved-" + own.id;
    const replacement = choices.find(one => one.id === savedId) ?? choice(store, who, repo, savedId);
    if (!replacement.start) return id;
    if (!ids.has(savedId)) choices.push(replacement);
    return savedId;
  });
  const setups = savedSetups(store, who.name, repo);
  for (const row of choices) {
    const saved = setups.workflows?.find(w => w.start.split("@")[0] === row.id && row.start);
    if (saved) { row.setup = saved.setup; row.setupFrom = row.name; }
  }
  return { ...state, ...(setups.project && { projectSetup: setups.project }), defaults: original, canChange, choices: choices.filter(row => row.problem !== unavailable ||
    state.all.includes(row.id) || state.project.includes(row.id)), next, limit };
}

export function saveTaskWorkflows(store: Store, who: VerifiedApprover, repo: string, all: unknown, digest: unknown, starts: unknown, now: Date, setupChange?: unknown) {
  return store.transact(() => {
    if (!access(store, who, repo)) throw new EngineError("not_operator", "Only a workspace operator can change New task.");
    if (setting(store, who.name, repo).digest !== digest) throw new EngineError("stale", stale);
    if (typeof all !== "boolean" || !Array.isArray(starts) || starts.length > limit)
      throw new EngineError("invalid_params", "Check the workflow selection.");
    const ids = starts.map(start => {
      const id = typeof start === "string" ? start.split("@")[0]! : "";
      if (!id || choice(store, who, repo, id).start !== start) throw new EngineError("stale", changed);
      return id;
    });
    if (new Set(ids).size !== ids.length) throw new EngineError("invalid_params", "Choose each workflow once.");
    const scope = all ? null : repo;
    const previous = all ? {} : savedSetups(store, who.name, repo);
    const parsed = setupDefaults.safeParse(setupChange === undefined ? {} : setupChange);
    if (!parsed.success || all && setupChange !== undefined) throw new EngineError("invalid_params", "Check the project setup.");
    const setups = { ...previous, ...parsed.data };
    const changedIds = new Set<string>();
    for (const { start } of parsed.data.workflows ?? []) {
      const id = start.split("@")[0]!;
      if (!saved.test(id) || changedIds.has(id) || choice(store, who, repo, id).start !== start) throw new EngineError("stale", changed);
      changedIds.add(id);
    }
    store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
      .run(key(who.name, scope), JSON.stringify({ ids, revision: randomUUID(), ...(Object.keys(setups).length && { setups }) }), now.toISOString());
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: scope, taskId: null, runId: null, source: "policy",
      action: "New task workflows", outcome: ids.length ? "saved" : "reset", detail: String(ids.length) });
    return { ok: true };
  });
}

export function taskPreset(raw: string) {
  const old = workflowPresetOf(raw);
  if (old) return { id: old.id, start: old.id, legacy: old };
  const [id] = raw.split("@");
  return id && (saved.test(id) || WORKFLOW_PRESETS.some(p => p.id === id)) && /^[^@]+@[a-f0-9]{64}$/.test(raw)
    ? { id, start: raw, legacy: null } : null;
}

export function taskSetupSelection(store: Store, who: VerifiedApprover, repo: string, pick: ReturnType<typeof taskPreset>) {
  const base = { actor: who.name, repo };
  if (!pick || pick.legacy) return base;
  access(store, who, repo);
  const row = choice(store, who, repo, pick.id);
  if (!row.start || row.start !== pick.start) throw new EngineError("stale", changed);
  return { ...base, picked: { start: row.start, name: row.name, summary: row.summary } };
}

export function startTaskWorkflow(store: Store, who: VerifiedApprover, repo: string, pick: NonNullable<ReturnType<typeof taskPreset>>,
  title: string, description: string, now: Date, words: { words?: "own" }, authorize?: (terms: unknown) => void, setup?: TaskSetup) {
  const input = { repo, title, description, ...words };
  access(store, who, repo);
  const resolved: Resolved = { flow: null };
  const prior = pick.legacy && recentPresetFlow(store, repo, pick.legacy);
  const id = prior?.copy && (!prior.unchanged || prior.copy.owner !== who.name) ? "saved-" + prior.copy.id : pick.id;
  const shown = choice(store, who, repo, id, resolved);
  if (!shown.start || (!pick.legacy && shown.start !== pick.start)) return { ok: false as const, message: changed };
  const preset = workflowPresetOf(id);
  if (resolved.terms) authorize?.(resolved.terms);
  const result = startPresetWorkflow(store, { ...input, preset, exact: resolved.flow }, who.name, now);
  if (result.ok && setup) {
    const outputs = store.getFlowCard(result.cardId)?.outputs;
    store.updateFlowCard(result.cardId, { outputs: { ...outputs, __setup: JSON.stringify(setup) } }, now);
  }
  if (result.ok && setup?.communication === "crew") startJobChat(store, { repo, actor: who.name, card: result.cardId, now, thread: store.openLeadThread(who.name, who, now).thread.id });
  return result;
}
