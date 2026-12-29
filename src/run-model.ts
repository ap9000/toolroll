/** Display only. The request, provider report and reason for choosing the request are different facts. */
import { isEffortLevel, type EffortLevel } from "./contracts/provider.js";
import { phaseOfRole, routeDigestOf, routeFromJson, type PhaseRoute } from "./phase-routing.js";
import { MODELS_JOIN, reportedModelOf } from "./reported-usage.js";
import { profileDigestOf, profileFromJson } from "./scope.js";
import type { Run, Store } from "./store.js";

export type RunModelChange = {
  requestedModel: string;
  reportedModel?: string;
  requestedEffort?: EffortLevel;
  reportedEffort?: EffortLevel;
  reason?: string;
  line: string;
};
export type DisplayRun = Run & { modelChange?: RunModelChange };

// Only explicit levels in the provider's saved usage. Never derive effort from a suffix,
// a token count, a CLI flag or the current settings.
function reportedEffortOf(json: unknown): EffortLevel | undefined {
  if (typeof json !== "string") return;
  try {
    const usage: unknown = JSON.parse(json);
    if (!usage || typeof usage !== "object") return;
    const levels = ["reasoning_effort", "effort"].filter(key => Object.hasOwn(usage, key))
      .map(key => (usage as Record<string, unknown>)[key]);
    if (isEffortLevel(levels[0]) && levels.every(level => level === levels[0])) return levels[0];
  } catch { /* incomplete usage */ }
}

/** A short name and the full name it stands for are the same model: "sonnet" and "claude-sonnet-5-6", or a name with its date. */
function sameModel(asked: string, used: string): boolean {
  const name = asked.replace(/\[1m\]$/, "");
  if (name === "default" || name === "best") return true;
  return used.split(MODELS_JOIN).every(one => one === name || one === asked || (one.startsWith(name + "-") && /^\d{8}$/.test(one.slice(name.length + 1)))
    || (/^(?:opus|sonnet|haiku|fable)$/.test(name) && one.startsWith(`claude-${name}-`)));
}

const MODEL_QUERY = `SELECT r.id, r.task_ref, r.role, r.provider, r.model, r.model_reported, r.usage_json,
      r.profile_digest, t.approved_profile_json,
      s.route_digest, s.phase, s.chosen, m.terminal_class, t.approved_route_json, t.proposed_route_json
    FROM run r LEFT JOIN run_route s ON s.run = r.id AND s.provider = r.provider AND s.model IS r.model
    LEFT JOIN fallback_move m ON m.to_run = r.id
    LEFT JOIN task_ref f ON f.id = r.task_ref AND f.backend = 'built-in'
    LEFT JOIN task_scope t ON t.task_id = f.external_id`;

function requestedModel(row: Record<string, unknown>, routes: Map<string, PhaseRoute | null>) {
  const chosen = row["chosen"];
  const fallback = chosen === "fallback";
  const digest = String(row["route_digest"]);
  const key = `${row["task_ref"]}:${digest}`;
  if (!routes.has(key)) {
    routes.set(key, null);
    for (const json of [row["approved_route_json"], row["proposed_route_json"]]) {
      const route = typeof json === "string" ? routeFromJson(json) : null;
      if (route && routeDigestOf(route) === digest) { routes.set(key, route); break; }
    }
  }
  const phase = phaseOfRole(row["role"] as Run["role"]);
  const leg = routes.get(key)?.legs.find(one => one.phase === phase && one.phase === row["phase"]);
  const request = fallback || (leg?.model === row["model"] && leg?.provider === row["provider"] && leg?.chosen === chosen) ? leg : undefined;
  const requested = request?.model ?? row["model"];
  if (typeof requested !== "string" || !requested) return null;
  // Builds also seal their effective effort in the execution profile when the route omitted it.
  let effort = request?.effort;
  const profileJson = row["approved_profile_json"];
  if (!effort && !fallback && row["role"] === "builder" && row["profile_digest"] && typeof profileJson === "string") {
    const profile = profileFromJson(profileJson);
    if (profile?.model === requested && profile.provider === row["provider"] && profileDigestOf(profile) === row["profile_digest"]) effort = profile.effort;
  }
  return { requested, effort, digest, request, fallback };
}

export function sessionEffort(store: Store, run: Run) {
  const row = store.handle.prepare(`${MODEL_QUERY} WHERE r.id = ?`).get(run.id);
  if (!row || run.modelReported?.includes(MODELS_JOIN)) return {};
  const effort = reportedEffortOf(row["usage_json"]);
  const asked = requestedModel(row, new Map());
  const requestedEffort = asked && !asked.fallback && asked.effort !== effort ? asked.effort : undefined;
  return { effort, requestedEffort };
}

/** Read only the admitted run ids, in one batch. A later plan must never supply an earlier run's effort. */
export function modelChanges(store: Store, ids: number[]): Map<number, RunModelChange> {
  const changes = new Map<number, RunModelChange>();
  if (!ids.length) return changes;
  const routes = new Map<string, PhaseRoute | null>();
  const rows = store.handle.prepare(`${MODEL_QUERY}
    WHERE r.id IN (SELECT value FROM json_each(?)) AND (r.model_reported IS NOT NULL AND (r.model_reported IS NOT r.model OR s.chosen = 'fallback') OR r.usage_json LIKE '%effort%')`);
  for (const row of rows.all(JSON.stringify(ids))) {
    const reported = row["model_reported"] ?? null;
    if (reported != null && (typeof reported !== "string" || !reported.split(MODELS_JOIN).every(reportedModelOf))) continue;
    const used = reported?.includes(MODELS_JOIN) ? undefined : reportedEffortOf(row["usage_json"]);
    const chosen = row["chosen"];
    const fallback = chosen === "fallback";
    if (!used && !fallback && (!reported || reported === row["model"])) continue;

    const facts = requestedModel(row, routes);
    if (!facts) continue;
    const { requested, effort, digest, request } = facts;
    const changedModel = reported && !sameModel(requested, reported);
    if (!changedModel && (!effort || !used || effort === used)) continue;
    const reason = fallback ? row["terminal_class"] === "usage-exhausted" ? "usage limit reached" : "approved fallback"
      : chosen === "override" ? "chosen for this task" : chosen === "pinned" ? "pinned"
      : chosen === "legacy" && digest.startsWith("profile:") ? "approved settings" : request?.selection?.kind === "trial" ? "model trial"
      : request?.selection?.kind === "rule" ? "project rule" : chosen === "recommended" ? "recommended" : undefined;
    const why = reason ? ` (${reason})` : "";
    const ask = `${requested}${effort ? ` at ${effort} effort` : ""}`;
    const actual = `${reported}${used ? ` at ${used} effort` : ""}`;
    const line = changedModel
      ? `Requested ${ask}${fallback ? "" : why}, used ${actual}${fallback ? why : ""}`
      : `${requested} — requested ${effort} effort${why}, used ${used}`;
    changes.set(Number(row["id"]), { requestedModel: requested, line, ...(reported && { reportedModel: reported }),
      ...(effort && { requestedEffort: effort }), ...(used && { reportedEffort: used }), ...(reason && { reason }) });
  }
  return changes;
}

export function displayRuns<T extends Run>(store: Store, runs: readonly T[]): (T & DisplayRun)[] {
  const changes = modelChanges(store, runs.map(run => run.id));
  return runs.map(run => {
    const modelChange = changes.get(run.id);
    return modelChange ? { ...run, modelChange } : run;
  });
}
