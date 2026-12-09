/**
 * The update journals and their small control records (docs/plans/zod-revamp.md, item 19): the desktop app's update
 * (`desktop-update.json` and the retained `receipt.json`) and `toolroll update`'s (`toolroll-update.json`,
 * `.last.json` and the stage's `update.json`), plus the request, stop, cancel and starting marks beside them.
 *
 * Every journal is Toolroll's own and carries `version: 1`, but the reader ignores keys it does not know: a rollback
 * runs an older Toolroll against a journal a newer one wrote, and every field added since 0.8.0 was added under the
 * same version. A newer version is refused plainly. Readers return the saved object itself once it parses, so a
 * journal saved again keeps its keys, their order and anything a newer release added. Paths, ownership, identities
 * and hashes are checked in plain code by the update modules after parsing, with their existing words.
 */

import { z } from "zod";
import { readVersioned, type ContractIssue } from "./contract.js";

/** What a reader made of a saved journal: the saved object itself, or path-named issues. */
export type JournalRead<T> = { ok: true; value: T } | { ok: false; issues: ContractIssue[] };

function journalOf<T>(schema: z.ZodType<T> & { shape: { version: z.ZodLiteral<number> } }, input: unknown): JournalRead<T> {
  const read = readVersioned(schema, input);
  // Catch values only let legacy-unchecked information pass validation; never apply them to the saved object.
  // Keep its original values, key order and keys a newer release added.
  return read.ok ? { ok: true, value: input as T } : read;
}

/** A finished run an update waits on (or stopped waiting on). */
const waitingSchema = z.object({ run: z.number(), on: z.string(), action: z.string().nullable(), since: z.string() });
const releasedCodingOwnerSchema = z.object({ pid: z.number(), nativePid: z.number().nullable() });

// ---- toolroll update ---------------------------------------------------------------------------------------------

export const RUNTIME_UPDATE_STEPS = ["verifying", "backing-up", "rehearsing", "switching", "restarting", "health"] as const;
/** `waiting-for-idle`: --when-idle, verified and waiting for live work to reach 0; new work is never paused. Not a step. */
export const RUNTIME_PHASES = ["scheduled", ...RUNTIME_UPDATE_STEPS, "waiting-for-idle", "complete", "rolling-back", "restored", "refused", "cancelled", "needs-attention"] as const;
export const RUNTIME_WHEN_MODES = ["now", "when-idle", "at"] as const;

const runtimeRefSchema = z.object({ version: z.string(), dist: z.string() });
const unitSchema = z.object({ unit: z.string(), pids: z.array(z.number()) });
const savedFileSchema = z.object({ path: z.string(), saved: z.string() });
/** A detached run host seen during a non-adopting switch/rollback whose exit must stay proven across refusals and resume. */
const switchRunHostSchema = z.object({ runId: z.number(), pid: z.number(), started: z.string() });
const carriedRunsSchema = z.object({
  adopted: z.number(),
  closedOut: z.number(),
  retired: z.number(),
  adoptionDoneAt: z.string().nullable().optional().catch(undefined),
});
const updateTimingSchema = z.object({
  stopStartedAt: z.string().nullable().optional().catch(undefined),
  /** When stopServices returned (the old worker gone): only a heartbeat or adoption record after this is the new worker's. */
  stoppedAt: z.string().nullable().optional().catch(undefined),
  /** When a restore's stop returned: only a heartbeat after this is the restored worker's. */
  restoreStoppedAt: z.string().nullable().optional().catch(undefined),
  healthyAt: z.string().nullable().optional().catch(undefined),
  restartMs: z.number().nullable().optional().catch(undefined),
});

export const runtimeUpdateJournalSchema = z.object({
  version: z.literal(1),
  id: z.string(), stateDir: z.string(), stageDir: z.string(),
  kind: z.string(),
  databaseFile: z.string(),
  from: runtimeRefSchema, to: runtimeRefSchema,
  /** The runtime the `toolroll` command ran when it was another build than the service's (`from`): its links are
   * switched from it too. `from` is always what the service ran, so it is what `--rollback` returns to. */
  command: runtimeRefSchema.exactOptional(),
  when: z.enum(RUNTIME_WHEN_MODES), at: z.string().nullable(), actor: z.string().catch(""),
  phase: z.string(), detail: z.string().catch(""), error: z.string().optional().catch(undefined),
  steps: z.array(z.object({ phase: z.string(), at: z.string() })),
  startedAt: z.string(), updatedAt: z.string(), finishedAt: z.string().optional().catch(undefined),
  package: z.object({ sha512: z.string(), repository: z.string(), workflow: z.string() }).exactOptional(),
  notes: z.array(z.string()).optional().catch(undefined),
  /** This run's own verified copies of the live database and coding catalog: what a failure restores. */
  backupPath: z.string().exactOptional(), backupHash: z.string().exactOptional(),
  codingBackupPath: z.string().exactOptional(), codingBackupHash: z.string().exactOptional(),
  /** A rollback installs the update's earlier backups (checked against their recorded hashes). */
  restoreFrom: z.object({ path: z.string(), hash: z.string(), updateId: z.string(), codingPath: z.string().exactOptional(), codingHash: z.string().exactOptional() }).exactOptional(),
  rehearsal: z.object({ tables: z.number(), rows: z.number() }).exactOptional(),
  /** The background service, recorded before it is stopped: its definition and the processes that must be gone. */
  service: unitSchema.exactOptional(),
  /** Each repo's watch daemon that runs this version, recorded the same way: switched with the service, and stopped and
   * restarted with it only when launchd had it loaded before the update (`loaded` absent: 0.8.1 stopped every one). */
  watches: z.array(unitSchema.extend({ loaded: z.boolean().exactOptional() })).exactOptional(),
  /** Recorded before each change so a resumed or failed run knows what to put back. */
  switched: z.object({
    links: z.array(z.object({ path: z.string(), previous: z.string() })),
    unit: savedFileSchema.nullable(),
    watches: z.array(savedFileSchema).exactOptional(),
    databaseRestored: z.boolean().exactOptional(),
  }).exactOptional(),
  /** What the live database held when a failed run restored its backup: nothing written is lost. The newest of `kept`. */
  keptAside: z.string().exactOptional(),
  /** The live database could not be read, so it was moved aside whole rather than copied. */
  keptAsideUnreadable: z.boolean().exactOptional(),
  /** Every copy kept aside, oldest first: a retried restore adds one and never drops the pointer to an earlier one. */
  kept: z.array(z.object({ path: z.string(), unreadable: z.boolean() })).exactOptional(),
  /** The restore put the backup back: a retried restore never puts it back again (what was written since belongs to
   * the restored version and would be lost), and it keeps a fresh copy aside before every attempt until then. */
  restoredDatabase: z.boolean().exactOptional(),
  /** A stale coding owner record this run released after proving its processes gone. */
  codingOwnerReleased: releasedCodingOwnerSchema.exactOptional(),
  seen: z.boolean().optional().catch(undefined),
  /** The finished run the update is waiting on (or stopped waiting on): what is in the way and the command that
   * clears it. Absent while it waits on ordinary running work. */
  waiting: waitingSchema.exactOptional(),
  /** Activation gate (feedback 191): while true, the new worker adopts live runs and heartbeats but claims nothing new. Cleared on commit. */
  activation: z.boolean().optional().catch(undefined),
  /** While true, stopping the old worker leaves detached run hosts alive for adoption instead of terminating them. */
  handoff: z.boolean().optional().catch(undefined),
  /** Live runs carried over across the restart (adopted, closed out from exit.json, and retired). */
  carried: carriedRunsSchema.exactOptional(),
  /** While waiting for idle: the task ids of the live runs it waits on (and chat or coding work, by kind). */
  waitingOn: z.array(z.string()).optional().catch(undefined),
  /** A person asked for Update now while it was scheduled or waiting for idle: it stopped waiting. */
  escalated: z.boolean().optional().catch(undefined),
  /** `toolroll update --node <path>`: the Node the service and every watch run from the switch on. */
  node: z.string().exactOptional(),
  /** Stop-to-healthy timing recorded for expected restart time estimates. */
  timing: updateTimingSchema.exactOptional(),
  /** Run hosts seen during a switch/rollback to a non-adopting runtime: kept across refusals and `update --resume`
   * so a vanishing or replaced pointer never bypasses proof that every original host identity has exited. */
  switchRunHosts: z.array(switchRunHostSchema).exactOptional(),
  custody: z.array(z.object({
    runId: z.number().int().positive(), lease: z.string(), generation: z.number().int().nonnegative(),
    launch: z.string(), workspace: z.string(), databaseGeneration: z.string(), applied: z.number().int().nonnegative(),
    legacy: z.boolean().exactOptional(),
  })).exactOptional(),
});

export type RuntimeUpdateJournalRecord = z.infer<typeof runtimeUpdateJournalSchema>;

export function readRuntimeUpdateJournal(input: unknown): JournalRead<RuntimeUpdateJournalRecord> {
  return journalOf(runtimeUpdateJournalSchema, input);
}

/** `updater-starting.json`: a launched or resuming updater on its way to `id`. Only `id` and `at` are read. */
const updaterStartingSchema = z.object({ id: z.unknown().exactOptional(), state: z.unknown().exactOptional(), at: z.unknown().exactOptional() });
/** The mark's update id and start time when it has them; a mark without them is no updater starting, as before. */
export function updaterStartingOf(input: unknown): { id: unknown; at: number } | null {
  const read = updaterStartingSchema.safeParse(input);
  if (!read.success) return null;
  return { id: read.data.id, at: Date.parse(typeof read.data.at === "string" ? read.data.at : String(read.data.at ?? "")) };
}

/** A staged release's `update.json` as pruning reads it: only `startedAt`, from a partial or older file alike. */
const stagedReleaseStartSchema = z.object({ startedAt: z.unknown().exactOptional() });

/**
 * When a staged release started, for pruning: `startedAt` as text (`""` when absent or when the file holds some other
 * JSON value). `null` for JSON `null`, and the folder's mtime stands in, as it does for a file that is not JSON.
 */
export function stagedStartedAt(input: unknown): string | null {
  const read = stagedReleaseStartSchema.safeParse(input);
  if (read.success) return String(read.data.startedAt ?? "");
  return input === null || input === undefined ? null : "";
}
