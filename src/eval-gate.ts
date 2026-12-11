/**
 * The eval world's dispatch gate (docs/plans/evals-nightly.md, part C), and the provider-gate logic the runner needs
 * at run time, ported from scripts/provider-gate.mjs so it ships in dist.
 *
 * An eval attempt runs in a world of its own (evals.ts). Before the world starts, the attempt's runner makes a gate
 * folder in the world's state folder (which every agent fence in the world denies) holding `gate.json`: the case's
 * dispatch limit. The world's processes find it through TOOLROLL_EVAL_GATE. Every provider dispatch the world makes
 * takes one numbered slot first (an exclusive create, so two dispatches never take the same one):
 *
 *   - every agent run the invocation gateway (invoke.ts) spawns: builder, planner, repair, reviewer, scout;
 *   - every lead request, which doesn't go through the gateway (direct API and subscription), and fleet chat's;
 *   - the helpers that would call a provider and keep no record (task sizing, flow drafts, subagent turns, the
 *     memory pass) refuse in an eval world instead.
 *
 * Past the limit the dispatch refuses and nothing is sent, and the gate remembers it was asked (the attempt then
 * fails). There is no dollar cap (the owner, 2026-10-30): what each dispatch cost is recorded, not limited. Outside an
 * eval world (no TOOLROLL_EVAL_GATE) nothing here changes anything; the variable only ever narrows, and a gate that
 * can't be read refuses every dispatch (fail closed).
 *
 * The runner reads the slots back after the attempt (`evalGateSlots`) and matches them to the world's records; a slot
 * no record accounts for, or a record no slot does, makes the attempt an error with unknown spending.
 */
import { createRequire } from "node:module";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { AuthMode } from "./keys.js";
import type { ProviderId } from "./provider.js";
import { authorizeProviderSpend, monthOf, resolveLiveBilling, worldInTrialApiSpend, type Billing } from "./spend.js";
import type { Database } from "./store.js";

export const EVAL_GATE_ENV = "TOOLROLL_EVAL_GATE";
/** Optional host spend policy enforced immediately before every provider dispatch inside a real eval world. */
type EvalGateSpend = {
  hostDb: string;
  worldDb?: string;
  person: string;
  paidApproved: boolean;
};
/** The gate's terms: how many provider dispatches the attempt may make, plus optional live host spend policy. */
export type EvalGateConfig = { v: 2; max: number; spend?: EvalGateSpend };
/** One slot a dispatch took. */
export type EvalGateSlot = { n: number; kind: string; pid: number; at: string };
export type EvalDispatch =
  | { active: false }
  | { active: true; ok: true; n: number }
  | { active: true; ok: false; why: string };

const CONFIG = "gate.json";
const SLOTS = "slots";
const OVER = "over-limit";
const SPEND_REFUSED = "spend-refused";
const MAX_GATE_BYTES = 4096;

type InProcessEvalSpendGate = {
  hostDb: Database;
  worldDbPath?: string;
  person: string;
  paidApproved: boolean;
  authModeOf?: (provider: ProviderId) => AuthMode | null;
  billingOf?: (provider: string) => Billing;
};

const IN_PROCESS_SPEND_GATES = new Map<string, InProcessEvalSpendGate>();
const sqlite = (): typeof import("node:sqlite") => createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

function openReadOnlyDb(path: string): Database | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    return new (sqlite().DatabaseSync)(path, { readOnly: true }) as unknown as Database;
  } catch {
    return null;
  }
}

/** Register an in-process live spend verifier for a gate directory (returns an unregister cleanup). */
export function registerEvalSpendGate(dir: string, gate: InProcessEvalSpendGate): () => void {
  let key: string;
  try { key = realpathSync(dir); } catch { key = dir; }
  IN_PROCESS_SPEND_GATES.set(key, gate);
  return () => {
    if (IN_PROCESS_SPEND_GATES.get(key) === gate) IN_PROCESS_SPEND_GATES.delete(key);
  };
}

/** At most `limit` bodies at once; the others start in the order they asked, as each running one ends (provider-gate
 * limiter). */
export function limiter(limit: number): <T>(body: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("a limiter takes a whole number, 1 or more");
  let running = 0;
  const queue: (() => void)[] = [];
  const next = (): void => { if (running < limit && queue.length > 0) { running += 1; queue.shift()!(); } };
  return <T>(body: () => Promise<T>): Promise<T> => new Promise<void>(start => { queue.push(start); next(); }).then(async () => {
    try { return await body(); } finally { running -= 1; next(); }
  });
}

/** Read a small regular file without following a link; null when it isn't one, is too big or can't be read. */
export function readNoFollow(path: string, maxBytes: number): Buffer | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); } catch { return null; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const out = Buffer.alloc(stat.size);
    let at = 0;
    while (at < out.length) {
      const got = readSync(fd, out, at, out.length - at, at);
      if (got === 0) break;
      at += got;
    }
    return at === out.length ? out : null;
  } catch { return null; } finally { closeSync(fd); }
}

const validSpend = (value: unknown): value is EvalGateSpend => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const one = value as Record<string, unknown>;
  return typeof one["hostDb"] === "string" && one["hostDb"].length > 0
    && (one["worldDb"] === undefined || (typeof one["worldDb"] === "string" && one["worldDb"].length > 0))
    && typeof one["person"] === "string" && one["person"].length > 0
    && typeof one["paidApproved"] === "boolean";
};

const validConfig = (value: unknown): value is EvalGateConfig => {
  if (typeof value !== "object" || value === null) return false;
  const one = value as Record<string, unknown>;
  return one["v"] === 2 && Number.isInteger(one["max"]) && (one["max"] as number) >= 0 && (one["max"] as number) <= 50
    && (one["spend"] === undefined || validSpend(one["spend"]));
};

/** Make a world's gate in `dir` (a fresh folder the runner owns): its terms, and an empty slots folder. Refuses a folder
 * that already holds a gate. */
export function openEvalGate(dir: string, config: EvalGateConfig): void {
  if (!validConfig(config)) throw new Error("an eval gate needs a whole dispatch limit");
  mkdirSync(join(dir, SLOTS), { recursive: false, mode: 0o700 });
  const fd = openSync(join(dir, CONFIG), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(config)); } finally { closeSync(fd); }
}

/** The world's gate, as this process's environment names it: null outside an eval world, its terms, or why it can't
 * be read (which refuses every dispatch). */
function evalWorldGate(env: Readonly<Record<string, string | undefined>> = process.env): { dir: string; config: EvalGateConfig } | { dir: string; problem: string } | null {
  const dir = env[EVAL_GATE_ENV];
  if (dir === undefined || dir === "") return null;
  const bytes = readNoFollow(join(dir, CONFIG), MAX_GATE_BYTES);
  if (bytes === null) return { dir, problem: "this eval world's dispatch gate can't be read, so nothing is dispatched" };
  let parsed: unknown;
  try { parsed = JSON.parse(bytes.toString("utf8")); } catch { parsed = null; }
  return validConfig(parsed) ? { dir, config: parsed } : { dir, problem: "this eval world's dispatch gate is malformed, so nothing is dispatched" };
}

function inferDispatchProvider(kind: string, explicitProvider: string | undefined, worldDb: Database | null): string | null {
  if (explicitProvider !== undefined && explicitProvider.trim() !== "") return explicitProvider.trim();
  if (kind.startsWith("lead:") || kind.startsWith("chat:")) {
    const p = kind.slice(5).trim();
    return p === "" ? null : p;
  }
  if (kind.endsWith(":compare")) {
    const p = kind.slice(0, -":compare".length).trim();
    return p === "" ? null : p;
  }
  if (kind.startsWith("run:") && worldDb !== null) {
    const runId = Number(kind.slice(4));
    if (Number.isSafeInteger(runId) && runId > 0) {
      const row = worldDb.prepare("SELECT provider FROM run WHERE id = ?").get(runId);
      if (typeof row?.["provider"] === "string" && row["provider"].trim() !== "") return row["provider"].trim();
    }
  }
  return null;
}

function recordSpendRefusal(dir: string, why: string, provider: string, now: Date): void {
  try {
    const fd = openSync(join(dir, SPEND_REFUSED), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, JSON.stringify({ why: why.slice(0, 500), provider: provider.slice(0, 80), at: now.toISOString() }));
    } finally {
      closeSync(fd);
    }
  } catch { /* first refusal already recorded or gate read-only */ }
}

function evaluateGateSpend(
  dir: string,
  spend: EvalGateSpend | undefined,
  kind: string,
  provider: string | undefined,
  now: Date,
): { ok: true } | { ok: false; why: string } {
  let key: string;
  try { key = realpathSync(dir); } catch { key = dir; }
  const registered = IN_PROCESS_SPEND_GATES.get(key);
  if (registered === undefined && spend === undefined) return { ok: true };

  let ownedHostDb: Database | null = null;
  let worldDb: Database | null = null;
  try {
    const hostDb = registered !== undefined ? registered.hostDb : (ownedHostDb = openReadOnlyDb(spend!.hostDb));
    if (hostDb === null) {
      return { ok: false, why: "Blocked by spend settings: host spend database cannot be read, so nothing is dispatched" };
    }
    const worldDbPath = registered !== undefined ? registered.worldDbPath : spend?.worldDb;
    if (worldDbPath !== undefined) {
      worldDb = openReadOnlyDb(worldDbPath);
      if (worldDb === null) {
        return { ok: false, why: "Blocked by spend settings: eval world database cannot be read, so nothing is dispatched" };
      }
    }
    const targetProvider = inferDispatchProvider(kind, provider, worldDb);
    if (targetProvider === null) {
      return { ok: false, why: "Blocked by spend settings: provider cannot be identified for this dispatch, so nothing is dispatched" };
    }
    const person = registered !== undefined ? registered.person : spend!.person;
    const paidApproved = registered !== undefined ? registered.paidApproved : spend!.paidApproved;
    const authModeOf = registered?.authModeOf;
    const billingOfOverride = registered?.billingOf;
    const month = monthOf(now);
    const extra = worldDb === null
      ? { apiMicrousd: 0, unpricedApi: 0 }
      : worldInTrialApiSpend(worldDb, hostDb, month.from, month.to, p => {
          const live = resolveLiveBilling(hostDb, p, {
            ...(authModeOf === undefined ? {} : { authModeOf }),
            ...(billingOfOverride === undefined ? {} : { billingOf: billingOfOverride }),
          });
          return live.ok ? live.billing : "api-key";
        });
    const auth = authorizeProviderSpend(hostDb, {
      provider: targetProvider,
      paidApproved,
      project: null,
      person,
      subagent: null,
      now,
      extraApiMicrousd: extra.apiMicrousd,
      extraUnpricedApi: extra.unpricedApi,
      checkPlanLimits: true,
      ...(worldDb === null ? {} : { extraPlanLimitDb: worldDb }),
      ...(authModeOf === undefined ? {} : { authModeOf }),
      ...(billingOfOverride === undefined ? {} : { billingOf: billingOfOverride }),
    });
    return auth.ok ? { ok: true } : { ok: false, why: auth.message };
  } finally {
    worldDb?.close();
    ownedHostDb?.close();
  }
}

/** Take one dispatch slot of this eval world, before a provider is called. Outside an eval world: `{ active: false }`. */
export function takeEvalDispatch(
  kind: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  now: Date = new Date(),
  provider?: string,
): EvalDispatch {
  const gate = evalWorldGate(env);
  if (gate === null) return { active: false };
  if ("problem" in gate) return { active: true, ok: false, why: gate.problem };
  const spendCheck = evaluateGateSpend(gate.dir, gate.config.spend, kind, provider, now);
  if (!spendCheck.ok) {
    recordSpendRefusal(gate.dir, spendCheck.why, provider ?? kind, now);
    return { active: true, ok: false, why: spendCheck.why };
  }
  const record = JSON.stringify({ kind: kind.slice(0, 80), pid: process.pid, at: now.toISOString() });
  for (let n = 1; n <= gate.config.max; n++) {
    let fd: number;
    try { fd = openSync(join(gate.dir, SLOTS, `${n}.json`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      return { active: true, ok: false, why: "this eval world's dispatch gate can't be written, so nothing is dispatched" };
    }
    try { writeSync(fd, record); } finally { closeSync(fd); }
    return { active: true, ok: true, n };
  }
  // Remembered for the runner: an attempt that asked past its limit is a fail, whatever it built.
  try { const fd = openSync(join(gate.dir, OVER), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600); closeSync(fd); } catch { /* the slots alone still hold the limit */ }
  return { active: true, ok: false, why: `this eval case's limit of ${gate.config.max} provider dispatches is reached (eval-dispatch-limit)` };
}

/** Whether this process is in an eval world (any gate named, readable or not): the helpers that keep no record refuse
 * there. */
export function inEvalWorld(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return evalWorldGate(env) !== null;
}

/** Whether a dispatch in this world asked past its limit (and was refused). */
export function evalGateOverLimit(dir: string): boolean {
  try { return lstatSync(join(dir, OVER)).isFile(); } catch { return false; }
}

/** Why a dispatch in this world was refused by the live spend gate, or null if none was refused. */
export function evalGateSpendRefusal(dir: string): string | null {
  const bytes = readNoFollow(join(dir, SPEND_REFUSED), MAX_GATE_BYTES);
  if (bytes === null) return null;
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as { why?: unknown };
    if (typeof parsed?.why === "string" && parsed.why.trim() !== "") return parsed.why;
  } catch { /* malformed marker still indicates refusal */ }
  return "eval dispatch refused by spend gate";
}

/** The slots a world's dispatches took, read back by the runner (never following a link). Null when the folder can't
 * be read whole: the runner then counts the world's spending as unknown. */
export function evalGateSlots(dir: string): EvalGateSlot[] | null {
  let names: string[];
  try { names = readdirSync(join(dir, SLOTS)); } catch { return null; }
  const slots: EvalGateSlot[] = [];
  for (const name of names) {
    const match = /^([1-9][0-9]{0,2})\.json$/.exec(name);
    if (match === null) return null;
    const bytes = readNoFollow(join(dir, SLOTS, name), MAX_GATE_BYTES);
    if (bytes === null) return null;
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>; } catch { return null; }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
      || typeof parsed["kind"] !== "string" || parsed["kind"] === ""
      || !Number.isSafeInteger(parsed["pid"]) || Number(parsed["pid"]) <= 0 || typeof parsed["at"] !== "string") return null;
    slots.push({ n: Number(match[1]), kind: typeof parsed["kind"] === "string" ? parsed["kind"] : "unknown", pid: Number(parsed["pid"]) || 0, at: typeof parsed["at"] === "string" ? parsed["at"] : "" });
  }
  return slots.sort((a, b) => a.n - b.n);
}
