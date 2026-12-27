/**
 * A Claude build's `--settings` as a file, when its fence makes the JSON too long for a command line (spawn E2BIG: a
 * policy-1 deny list naming hundreds of sibling checkouts is hundreds of KB, which the macOS launch quotes again into
 * its `sh -c` string). The file holds exactly the JSON the argv would have carried; no policy, deny path or grant
 * changes. It is the launch's own: made fresh (O_EXCL, never following a link) with mode 0600 in the launch's private
 * folder, under a random name, removed after the run with that folder. The agent reads it (Claude, inside the fence,
 * loads it) and never writes it: the spawn's fence denies writes to it (FenceGrants.writeDenies), and the sandbox
 * runtime keeps every folder above a write deny from being moved or removed.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { FenceGrants } from "./agent-fence.js";

/** Longest settings JSON still passed inline (bytes). A fence beyond it rides a launch file instead. Well under Linux's
 * 128 KiB per-argument limit and macOS's 1 MiB ARG_MAX, even quoted a second time into a `sh -c` string. */
export const LAUNCH_SETTINGS_INLINE_MAX = 64 * 1024;

/** Whether this settings JSON goes in a launch file rather than on the command line. */
export const settingsNeedFile = (json: string, carriesFence: boolean): boolean =>
  carriesFence && Buffer.byteLength(json, "utf8") > LAUNCH_SETTINGS_INLINE_MAX;

/**
 * Writes `json` to a new file in `dir` (the launch's own 0700 folder, as its real path) and returns the file's path.
 * Refuses an existing name or a link in its place; the mode is 0600 whatever the umask.
 */
export function writeLaunchSettings(dir: string, json: string): string {
  const file = join(dir, `settings-${randomBytes(12).toString("hex")}.json`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const bytes = Buffer.from(json, "utf8");
    let at = 0;
    while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at);
  } catch (error) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw error;
  }
  closeSync(fd);
  return file;
}

/** The spawn's fence with the launch file write-denied: everything else exactly as given. */
export function launchSettingsGrants(grants: FenceGrants, file: string): FenceGrants {
  return { ...grants, ...(grants.guard ? { guard: { ...grants.guard, settings: [...grants.guard.settings ?? [], file] } } : {}), writeDenies: [...grants.writeDenies ?? [], file] };
}

/** Removes the launch file (its folder's own cleanup removes it too). */
export function removeLaunchSettings(file: string | null): void {
  if (file !== null) rmSync(file, { force: true });
}
