/**
 * 4-Bucket Quota-Aware Model Routing.
 *
 * Deterministically routes work across four capability/cost buckets (`premium`, `high`, `medium`, `low`)
 * and protects flagship Lead quota with a configurable remaining-headroom floor (default 20%).
 *
 * Precedence invariant: an explicit user model selection ALWAYS wins over bucket routing and headroom
 * step-downs. Flagship Lead turns (`isLead: true`) are never stepped down by the headroom floor.
 */
import { headroomFrom, type PhaseRoute, type ProviderRoom } from "./phase-routing.js";
import type { Phase } from "./provider.js";
import type { Store } from "./store.js";

export type ModelBucket = "premium" | "high" | "medium" | "low";

type RoutingTaskKind =
  // low
  | "memory-extract"
  | "title-summary"
  | "triage"
  | "single-file-check"
  // medium
  | "single-file-edit"
  | "targeted-test"
  | "simple-fix"
  // high
  | "multi-file-build"
  | "refactor"
  | "review"
  // premium
  | "lead-architecture"
  | "lead-planning"
  | "deep-build";

type ProviderFamily = "claude" | "codex" | "gemini";

export const DEFAULT_HEADROOM_FLOOR_PERCENT = 20;

const BUCKET_MODELS: Readonly<Record<ProviderFamily, Readonly<Record<ModelBucket, string>>>> = Object.freeze({
  claude: Object.freeze({
    low: "claude-haiku-5-5",
    medium: "claude-sonnet-5-6",
    high: "claude-sonnet-5-6",
    premium: "claude-opus-5-6",
  }),
  codex: Object.freeze({
    low: "gpt-5.4-mini",
    medium: "gpt-5.4",
    high: "gpt-5.4",
    premium: "gpt-5.4",
  }),
  gemini: Object.freeze({
    low: "gemini-2.5-flash",
    medium: "gemini-2.5-pro",
    high: "gemini-2.5-pro",
    premium: "gemini-2.5-pro",
  }),
});

const TASK_KIND_BUCKET: Readonly<Record<RoutingTaskKind, ModelBucket>> = Object.freeze({
  "memory-extract": "low",
  "title-summary": "low",
  "triage": "low",
  "single-file-check": "low",
  "single-file-edit": "medium",
  "targeted-test": "medium",
  "simple-fix": "medium",
  "multi-file-build": "high",
  "refactor": "high",
  "review": "high",
  "lead-architecture": "premium",
  "lead-planning": "premium",
  "deep-build": "premium",
});

const TASK_KIND_LABEL: Readonly<Record<RoutingTaskKind, string>> = Object.freeze({
  "memory-extract": "memory extraction",
  "title-summary": "title/summary formatting",
  "triage": "triage and classification",
  "single-file-check": "a read-only single-file check",
  "single-file-edit": "a single-file edit",
  "targeted-test": "a targeted test run",
  "simple-fix": "a straightforward fix",
  "multi-file-build": "a multi-file build",
  "refactor": "a refactor",
  "review": "build review",
  "lead-architecture": "Lead architecture",
  "lead-planning": "Lead planning",
  "deep-build": "a deep build",
});

const STEP_DOWN_MAP: Readonly<Record<ModelBucket, ModelBucket>> = Object.freeze({
  premium: "high",
  high: "medium",
  medium: "low",
  low: "low",
});

export type HeadroomReading = {
  provider: string;
  /** Percentage of quota remaining (0..100), or null when unknown/stale. */
  remainingPercent: number | null;
  fiveHourUsedPercent?: number | null;
  weeklyUsedPercent?: number | null;
  /** The binding window name when known ("5-hour" | "weekly"). */
  bindingWindow?: "5-hour" | "weekly" | null;
};

export type ModelRoutingInput = {
  /** Task kind to classify into a bucket. Ignored when `bucket` is explicitly supplied. */
  taskKind?: RoutingTaskKind;
  /** Explicit bucket override (used when caller already classified the task). */
  bucket?: ModelBucket;
  /** Active provider identifier (e.g. "claude", "claude-subscription", "anthropic-api", "codex", "gemini", "openrouter-api"). */
  provider: string;
  /** True for flagship Lead turns, which are protected by the headroom floor and never stepped down. */
  isLead?: boolean;
  /** Explicit user-chosen model override. When non-empty and not "default", ALWAYS wins. */
  explicitModel?: string | null;
  /** Optional fallback/configured model when provider family is unknown or policy disallows the bucket model. */
  fallbackModel?: string | null;
  /** True when the caller is running a sealed route leg (e.g. a sealed plan, build or review leg): never stepped down. */
  sealed?: boolean;
  /** Quota headroom reading (single reading or list of ProviderRoom snapshots). */
  headroom?: HeadroomReading | readonly ProviderRoom[] | null;
  /** Minimum remaining headroom (%) reserved for flagship Lead (default 20). */
  headroomFloorPercent?: number;
  /** Optional policy gate (e.g. `store.agentPolicyRefusal(provider, model) === null`). */
  policyAllowed?: (provider: string, model: string) => boolean;
};

export type ModelRoutingDecision = {
  /** Effective bucket after any headroom step-down. */
  bucket: ModelBucket;
  /** Initial classified bucket before any headroom step-down. */
  requestedBucket: ModelBucket;
  provider: string;
  providerFamily: ProviderFamily | null;
  model: string;
  steppedDown: boolean;
  explicitOverride: boolean;
  remainingHeadroomPercent: number | null;
  headroomFloorPercent: number;
  /** Concise plain-English explanation suitable for folded PlanSheet Details. */
  routingReason: string;
};

/** Classify a task kind into one of the four deterministic routing buckets. */
function classifyTaskBucket(taskKind: RoutingTaskKind): ModelBucket {
  return TASK_KIND_BUCKET[taskKind];
}

/** Step a bucket down one level (`premium → high`, `high → medium`, `medium → low`, `low → low`). */
export function stepDownBucket(bucket: ModelBucket): ModelBucket {
  return STEP_DOWN_MAP[bucket];
}

/** Map a Toolroll provider id (and optional reference model for OpenRouter) to a routing family. */
function providerFamilyOf(provider: string, referenceModel?: string | null): ProviderFamily | null {
  const p = provider.trim().toLowerCase();
  if (p === "claude" || p === "claude-subscription" || p === "anthropic-api" || p === "anthropic") return "claude";
  if (p === "codex" || p === "codex-subscription" || p === "openai" || p === "openai-api") return "codex";
  if (p === "gemini" || p === "gemini-subscription" || p === "antigravity" || p === "google") return "gemini";
  if (p === "openrouter-api" || p === "openrouter") {
    const ref = (referenceModel ?? "").trim().toLowerCase();
    if (ref.startsWith("anthropic/") || ref.includes("claude")) return "claude";
    if (ref.startsWith("openai/") || ref.includes("gpt-")) return "codex";
    if (ref.startsWith("google/") || ref.includes("gemini")) return "gemini";
  }
  return null;
}

/** Format a bucket model for the target provider (preserving OpenRouter vendor prefixes when needed). */
export function modelForBucket(provider: string, bucket: ModelBucket, referenceModel?: string | null): string | null {
  const family = providerFamilyOf(provider, referenceModel);
  if (family === null) return null;
  const base = BUCKET_MODELS[family][bucket];
  if (provider.trim().toLowerCase() === "openrouter-api" || provider.trim().toLowerCase() === "openrouter") {
    const prefix = family === "claude" ? "anthropic/" : family === "codex" ? "openai/" : "google/";
    // OpenRouter writes a Claude version with a dot: anthropic/claude-haiku-5.5.
    return `${prefix}${family === "claude" ? base.replace(/-(\d+)-(\d+)$/, "-$1.$2") : base}`;
  }
  return base;
}

/** Convert a ProviderRoom (5-hour and weekly used percentages) into a HeadroomReading. */
function headroomReadingFromRoom(room: ProviderRoom): HeadroomReading {
  const five = room.fiveHour;
  const week = room.weekly;
  if (five === null && week === null) {
    return { provider: room.provider, remainingPercent: null, fiveHourUsedPercent: null, weeklyUsedPercent: null, bindingWindow: null };
  }
  const fiveVal = five ?? -1;
  const weekVal = week ?? -1;
  const maxUsed = Math.max(fiveVal, weekVal);
  const clampedUsed = Math.max(0, Math.min(100, maxUsed));
  const remaining = Math.round((100 - clampedUsed) * 10) / 10;
  const bindingWindow: "5-hour" | "weekly" = weekVal > fiveVal ? "weekly" : "5-hour";
  return {
    provider: room.provider,
    remainingPercent: remaining,
    fiveHourUsedPercent: five,
    weeklyUsedPercent: week,
    bindingWindow,
  };
}

/** Read current quota headroom for a provider from the Toolroll store's provider_limit table. */
export function readProviderHeadroom(store: Store, provider: string, now = new Date()): HeadroomReading {
  const normalized = provider.trim().toLowerCase();
  const family = providerFamilyOf(provider);
  const limitProvider = normalized === "antigravity" ? "antigravity" : family === "claude" ? "claude" : family === "codex" ? "codex" : family === "gemini" ? "gemini" : provider;
  let rooms: ProviderRoom[] = [];
  try {
    rooms = headroomFrom(store.providerLimits(), now);
  } catch {
    rooms = [];
  }
  const room = rooms.find(one => one.provider === limitProvider);
  if (!room) {
    return { provider: limitProvider, remainingPercent: null, fiveHourUsedPercent: null, weeklyUsedPercent: null, bindingWindow: null };
  }
  return headroomReadingFromRoom(room);
}

function resolveHeadroom(
  provider: string,
  referenceModel: string | null | undefined,
  headroom: ModelRoutingInput["headroom"],
): HeadroomReading | null {
  if (headroom == null) return null;
  if (!Array.isArray(headroom)) return headroom as HeadroomReading;
  const rooms = headroom as readonly ProviderRoom[];
  const family = providerFamilyOf(provider, referenceModel);
  const target = family ?? provider.trim().toLowerCase();
  const matched = rooms.find(one => one.provider === target || providerFamilyOf(one.provider) === family);
  return matched ? headroomReadingFromRoom(matched) : null;
}

function providerDisplayName(provider: string, family: ProviderFamily | null): string {
  if (family === "claude") return "Claude";
  if (family === "codex") return "Codex";
  if (family === "gemini") return "Gemini";
  return provider;
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

/**
 * Deterministically route a task to a model across the 4 buckets with headroom floor protection.
 *
 * Rules:
 * 1. Explicit user model override (`explicitModel`) ALWAYS wins.
 * 2. Task is classified into `premium | high | medium | low`.
 * 3. When `!isLead` and provider remaining quota headroom is below `headroomFloorPercent` (default 20%),
 *    step down one bucket (`premium → high`, `high → medium`, `medium → low`) and explain why in `routingReason`.
 * 4. Optional `policyAllowed` gate ensures installation model policy is respected.
 */
export function routeModel(input: ModelRoutingInput): ModelRoutingDecision {
  const floor = typeof input.headroomFloorPercent === "number" && Number.isFinite(input.headroomFloorPercent)
    ? Math.max(0, Math.min(100, input.headroomFloorPercent))
    : DEFAULT_HEADROOM_FLOOR_PERCENT;
  const requestedBucket: ModelBucket = input.bucket ?? (input.taskKind !== undefined ? classifyTaskBucket(input.taskKind) : "medium");
  const isLead = input.isLead === true;
  const reference = input.explicitModel ?? input.fallbackModel ?? null;
  const family = providerFamilyOf(input.provider, reference);
  const reading = resolveHeadroom(input.provider, reference, input.headroom);
  const remaining = reading?.remainingPercent ?? null;

  // 1. Explicit user model selection ALWAYS wins.
  const explicit = typeof input.explicitModel === "string" ? input.explicitModel.trim() : "";
  if (explicit !== "" && explicit.toLowerCase() !== "default") {
    return {
      bucket: requestedBucket,
      requestedBucket,
      provider: input.provider,
      providerFamily: family,
      model: explicit,
      steppedDown: false,
      explicitOverride: true,
      remainingHeadroomPercent: remaining,
      headroomFloorPercent: floor,
      routingReason: `Kept your selected model (${explicit}).`,
    };
  }

  // 1b. A sealed leg is never stepped down: only an unsealed build may step down before sealing.
  if (input.sealed === true) {
    const sealedModel = (typeof input.fallbackModel === "string" && input.fallbackModel.trim() !== "" ? input.fallbackModel.trim() : null)
      ?? modelForBucket(input.provider, requestedBucket, input.fallbackModel)
      ?? "default";
    return {
      bucket: requestedBucket,
      requestedBucket,
      provider: input.provider,
      providerFamily: family,
      model: sealedModel,
      steppedDown: false,
      explicitOverride: false,
      remainingHeadroomPercent: remaining,
      headroomFloorPercent: floor,
      routingReason: `Kept sealed model (${sealedModel}).`,
    };
  }

  // 2. Apply headroom floor protection for non-Lead workers.
  const belowFloor = !isLead && remaining !== null && remaining < floor;
  const candidateBucket = belowFloor ? stepDownBucket(requestedBucket) : requestedBucket;
  const steppedDown = belowFloor && candidateBucket !== requestedBucket;

  // 3. Resolve concrete model for the effective bucket.
  const chosen = modelForBucket(input.provider, candidateBucket, input.fallbackModel);
  const fallback = typeof input.fallbackModel === "string" && input.fallbackModel.trim() !== "" ? input.fallbackModel.trim() : null;
  let model = chosen ?? fallback ?? "default";
  let policyNote: string | null = null;

  if (chosen !== null && input.policyAllowed !== undefined && !input.policyAllowed(input.provider, chosen)) {
    model = fallback ?? chosen;
    policyNote = `policy kept ${model}`;
  }

  // 4. Build concise plain-English routingReason.
  const label = input.taskKind !== undefined ? TASK_KIND_LABEL[input.taskKind] : `${requestedBucket}-tier work`;
  const provName = providerDisplayName(input.provider, family);
  let routingReason: string;
  if (steppedDown && remaining !== null) {
    const windowWords = reading?.bindingWindow ? ` (${reading.bindingWindow} window)` : "";
    routingReason = `Stepped down from ${requestedBucket} to ${candidateBucket} (${model}) because ${provName} has ${formatPercent(remaining)} quota left${windowWords}, below the ${formatPercent(floor)} floor reserved for Lead.`;
  } else if (belowFloor && requestedBucket === "low" && remaining !== null) {
    routingReason = `Kept ${candidateBucket} bucket (${model}) for ${label}; ${provName} has ${formatPercent(remaining)} quota left (already at lowest tier).`;
  } else if (isLead && remaining !== null && remaining < floor) {
    routingReason = `Protected Lead on ${requestedBucket} bucket (${model}) even with ${formatPercent(remaining)} ${provName} quota left (${formatPercent(floor)} floor reserved for Lead).`;
  } else {
    routingReason = `Routed to ${candidateBucket} bucket (${model}) for ${label}.`;
  }
  if (policyNote !== null) {
    routingReason = `${routingReason} (${policyNote})`;
  }

  return {
    bucket: candidateBucket,
    requestedBucket,
    provider: input.provider,
    providerFamily: family,
    model,
    steppedDown,
    explicitOverride: false,
    remainingHeadroomPercent: remaining,
    headroomFloorPercent: floor,
    routingReason,
  };
}

/** Convenience helper wired to Toolroll's Store: reads current provider headroom and policy automatically. */
export function routeWorkerModel(
  store: Store,
  input: Omit<ModelRoutingInput, "headroom" | "policyAllowed"> & { now?: Date; checkPolicy?: boolean },
): ModelRoutingDecision {
  const now = input.now ?? new Date();
  const headroom = readProviderHeadroom(store, input.provider, now);
  const policyAllowed = input.checkPolicy === false
    ? undefined
    : (provider: string, model: string) => store.agentPolicyRefusal(provider, model) === null;
  return routeModel({
    ...input,
    headroom,
    ...(policyAllowed === undefined ? {} : { policyAllowed }),
  });
}

/** Map a PhaseRoute's task sizing / quality signals to one of the 4 buckets for PlanSheet explanation. */
function bucketForPhaseRoute(route: PhaseRoute, phase: Phase = "build"): ModelBucket {
  if (phase === "review") return "high";
  if (route.qualityMode === "strict" || route.size?.risky === true) return "high";
  if (route.size?.size === "large") return "high";
  if (route.size?.size === "small") return "medium";
  return "high";
}

/**
 * Compute a plain-English quota/bucket routing reason for a task's PhaseRoute (shown inside folded
 * Details on PlanSheet when quota headroom protection stepped the worker down or applies).
 * Returns null when an explicit user override/pin owns the leg or when headroom is healthy and
 * no special quota note is needed.
 */
export function quotaRoutingReasonForRoute(
  store: Store,
  route: PhaseRoute | null,
  now = new Date(),
  floor = DEFAULT_HEADROOM_FLOOR_PERCENT,
): string | null {
  if (route === null) return null;
  const buildLeg = route.legs.find(one => one.phase === "build");
  if (!buildLeg || buildLeg.problem !== null) return null;
  if (buildLeg.chosen === "override" || buildLeg.chosen === "pinned") return null;
  const headroom = readProviderHeadroom(store, buildLeg.provider, now);
  if (headroom.remainingPercent === null || headroom.remainingPercent >= floor) return null;
  const decision = routeModel({
    bucket: bucketForPhaseRoute(route, "build"),
    provider: buildLeg.provider,
    fallbackModel: buildLeg.model,
    headroom,
    headroomFloorPercent: floor,
    isLead: false,
  });
  return decision.steppedDown ? decision.routingReason : null;
}
