import { INSTALLATION_SCOPE, resolvePhaseAgent } from "../agentconfig.js";
import { isSubscriptionChatProvider } from "../converse.js";
import { agentsReadOf } from "../engine-reads.js";
import { deviceActors, onlyKeys, refuse, sha256, stringOf } from "../engine-service.js";
import { applyModelChoices, browserWords, rowAt, SLOTS, stateDigest, withRepairFollowing } from "../model-choices.js";
import { leadConfigFor, projectLead, saveSubscriptionLead } from "../project-lead.js";
import type { ServerRuntime } from "../server/runtime.js";
import { reviewSuggestion } from "../server/review-suggestion.js";
import type { createSettingsHandlers } from "../server/settings.js";
import type { PairedDevicePrincipal as Phone } from "./daemon.js";
import { verifyBoundPhoneAction, renewPasskeyLease, sessionRequested, type PasskeyActionProof } from "./passkey-gate.js";
import { phoneProjects } from "./projects.js";
import { canonicalJson, passkeyProofDetail, type RepairPreview } from "./webauthn.js";

type Params = Record<string, unknown>;
type Catalog = { provider: string; label: string; logo: string; roles: string[]; options: { value: string; label: string }[] };
const slots = SLOTS.filter(slot => slot.tier === "routine" && slot.phase !== "repair");
const fields = ["project", "role", "provider", "model", "clear", "digest"];

export function createCompanionAgents(runtime: ServerRuntime, settings: ReturnType<typeof createSettingsHandlers>,
  checkAgents: () => Promise<void>, changed: () => void) {
  const { store } = runtime;
  const gate = deviceActors(runtime, { sameWorkspace: true });

  function access(p: Phone, write: boolean) {
    gate.admit(p);
    gate.approver(p, "An approver can see these settings.");
    const operator = store.isInstanceOperator(p.accountName) && !store.isDemo();
    if (write && !operator) refuse("not_operator", "Only an instance operator can change agents and models.");
    return operator;
  }

  function scopeOf(p: Phone, params: Params) {
    const project = stringOf(params, "project", true)!;
    const projects = phoneProjects(runtime, p);
    const repo = project === "all" ? null : projects.find(one => one.id === project)?.repo ?? refuse("not_found", "Project unavailable.");
    const scope = repo ?? INSTALLATION_SCOPE;
    const state = stateDigest(store, scope);
    const digest = sha256(JSON.stringify([state, store.getChatConfig(), projectLead(store, repo)]));
    return { project, repo, scope, state, digest, projects: projects.map(({ id, name }) => ({ id, name })) };
  }

  // The console owns role eligibility, model options, configured providers and the check's rate limit.
  function catalogOf(p: Phone, scope: string): Catalog[] {
    return gate.as(p, () => {
      const view = settings.roleMenus(runtime.clock(), new URLSearchParams({ scope, agents: "all" }));
      if (view.scope !== scope) refuse("not_found", "Project unavailable.");
      const catalog = new Map<string, Catalog>();
      for (const role of view.roles) {
        if (!slots.some(slot => slot.phase === role.key)) continue;
        for (const { provider, label, options } of role.groups) {
          const group = catalog.get(provider) ?? { provider, logo: provider, label, options, roles: [] };
          group.roles.push(role.key);
          catalog.set(provider, group);
        }
      }
      // The paired channel is subscription-only. API keys and metered Lead chat stay on the Mac.
      for (const { provider, agent, label } of settings.availableLeadProviders()) {
        if (!isSubscriptionChatProvider(provider)) continue;
        const options = catalog.get(agent)?.options.filter(option => option.value !== "default") ?? [];
        catalog.set(provider, { provider, logo: agent, label, roles: ["lead"], options: [{ value: "default", label: "Default" }, ...options] });
      }
      return [...catalog.values()];
    });
  }

  function read(p: Phone, params: Params) {
    const canChange = access(p, false);
    onlyKeys(params, ["project"]);
    const { project, projects, repo, scope, digest } = scopeOf(p, params);
    const inventory = agentsReadOf(runtime.localAgents, canChange ? "full" : "summary");
    const lead = leadConfigFor(store, repo);
    const roles = slots.map(slot => {
      const resolved = resolvePhaseAgent(store, slot.phase, repo, {});
      const pair = resolved.ok && resolved.source !== "default" ? resolved.spec : rowAt(store, scope, slot);
      return { role: slot.phase, provider: pair?.provider ?? null, model: pair?.model ?? null, overridden: repo !== null && rowAt(store, scope, slot) !== null };
    });
    const catalog = canChange ? catalogOf(p, scope) : [];
    const offer = canChange ? reviewSuggestion(runtime, p.accountName, repo, runtime.clock()) : undefined;
    return { version: 1, project, projects, canChange, digest,
      agents: inventory.agents.map(({ id, name, state }) => ({ id, name, logo: id, state })), checkedAt: inventory.checkedAt,
      roles: [...roles, { role: "lead", provider: lead?.provider ?? null, model: lead?.model ?? null, overridden: projectLead(store, repo) !== null }],
      catalog, ...(offer && catalog.some(group => group.provider === offer.provider && group.roles.includes("review") &&
        group.options.some(option => option.value === offer.model)) ? { reviewSuggestion: offer } : {}) };
  }

  function derive(p: Phone, params: Params) {
    access(p, true);
    const { project, repo, scope, state, digest, projects } = scopeOf(p, params);
    if (digest !== params["digest"]) refuse("stale", "Models changed on the Mac. Reload and choose again.");
    const role = stringOf(params, "role", true)!;
    const slot = slots.find(one => one.phase === role);
    if (!slot && role !== "lead") refuse("invalid_params", "Choose a role.");
    const clear = params["clear"] === true;
    const provider = stringOf(params, "provider", !clear);
    const model = stringOf(params, "model", !clear);
    if (clear) {
      if (repo === null || provider !== null || model !== null) refuse("invalid_params", "Only project overrides can be reset.");
    } else {
      if (params["clear"] !== undefined || !catalogOf(p, scope).some(group => group.provider === provider &&
        group.roles.includes(role) && group.options.some(option => option.value === model))) refuse("invalid_params", "Choose an available model.");
      if (!slot && repo !== null && !store.getChatConfig()) refuse("unconfigured", "Choose a Lead for All projects first.");
    }
    const title = projects.find(one => one.id === project)?.name ?? "All projects";
    // Both challenge and commit use the web writer's reconciliation. Sign the effective
    // choice as well as whether an override is removed, including the strong tier.
    const to = provider === null ? null : { provider, model };
    const repairFollowed: RepairPreview[] = slot ? withRepairFollowing(store, scope, [{ slot, to }]).followed
      .map(row => ({ tier: row.slot.tier, clear: row.to === null, provider: row.effective.provider,
        ...(row.effective.model === null ? {} : { model: row.effective.model }) })) : [];
    const binding = { verb: "policy", action: "models", project, title, digest, role, provider, model, repairFollowed } as const;
    return { binding, repo, scope, state, slot };
  }

  return (proofOf: (p: Phone, params: Params) => PasskeyActionProof) => ({
    read,
    check: async (p: Phone, params: Params) => {
      access(p, true);
      onlyKeys(params, ["project"]);
      scopeOf(p, params);
      await gate.guarded(p, checkAgents);
      access(p, true);
      return read(p, params);
    },
    challenge: (p: Phone, params: Params) => {
      onlyKeys(params, [...fields, "verb", "action"]);
      return store.transact(() => derive(p, params).binding);
    },
    set: (p: Phone, params: Params) => {
      let sessionId: string | undefined;
      const result = store.transact(() => {
        const { binding, repo, scope, state, slot } = derive(p, params);
        if ((!params["assertion"] && !sessionRequested(params)) || !params["challenge"]) refuse("passkey_required", "Confirm this change with your passkey.");
        onlyKeys(params, [...fields, "useFreshSession", "assertion", "challenge", "repairFollowed"]);
        // A phone that only understands a single role cannot consent to additional changes.
        if (canonicalJson(params["repairFollowed"] ?? []) !== canonicalJson(binding.repairFollowed)) {
          return refuse("stale", "Review the repair models before saving this change.");
        }
        const actor = p.accountName, now = runtime.clock();
        const proof = proofOf(p, params);
        if (proof.kind === "lease") sessionId = proof.sessionId;
        const verified = verifyBoundPhoneAction(store, { accountName: actor, repo, ...(repo === null ? { anyProject: true } : {}),
          verb: "policy", expectedBinding: binding, proof, now });
        if (!verified.ok) return refuse(proof.kind === "lease" ? "passkey_step_up_required" : "passkey_required", verified.message);
        const { provider, model } = binding;
        let notice: string | null = null;
        if (slot) {
          const to = provider === null ? null : { provider, model };
          const applied = applyModelChoices(store, { scope, change: [{ slot, to }], expected: { state }, strict: true, followRepair: true,
            knownProject: path => phoneProjects(runtime, p).some(one => one.repo === path) },
          { actor, generation: verified.accountGeneration, method: "passkey-now", live: () => gate.stands(p) }, now);
          if (!applied.ok) return refuse(applied.reason, browserWords(applied.problem));
          const notes = [];
          if (applied.repairFollowed?.length) notes.push("Repairs now follow the builder.");
          if (applied.unresolved !== null) notes.push("Some roles still need a model before you can file tasks.");
          notice = notes.join(" ") || null;
        } else {
          const lead = settings.availableLeadProviders().find(one => one.provider === provider);
          if (provider === null) saveSubscriptionLead(store, repo, null, actor, now);
          else if (lead && isSubscriptionChatProvider(lead.provider) && model !== null) saveSubscriptionLead(store, repo, { provider: lead.provider, model }, actor, now);
          else return refuse("invalid_params", "Choose a subscription for Lead.");
        }
        store.recordAction({ at: now.toISOString(), actor, repo, taskId: null, runId: null, source: "request",
          action: `Set ${binding.role} model to ${provider === null ? "defaults" : provider + " " + model}`, outcome: sessionRequested(params) ? "passkey-fresh" : "passkey",
          detail: passkeyProofDetail({ at: now, provedAtMs: verified.provedAtMs, generation: verified.accountGeneration, digest: sha256(JSON.stringify(binding)), verb: "policy",
            credentialId: verified.credentialId, pairedDeviceId: verified.deviceId, be: verified.be, bs: verified.bs }) });
        return { ...read(p, { project: binding.project }), repairFollowed: binding.repairFollowed, notice };
      });
      if (sessionId) renewPasskeyLease(store, { ...p, id: sessionId, now: runtime.clock() });
      changed();
      return result;
    },
  });
}
