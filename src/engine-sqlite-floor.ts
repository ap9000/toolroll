/**
 * SQLite WAL-reset corruption bug floor check for multi-process WAL coexistence (Slices 1–4).
 *
 * SQLite's documented WAL-reset corruption bug (https://sqlite.org/wal.html#the_wal_reset_bug)
 * affects 3.7.0–3.51.2 under concurrent writers + checkpoints and was fixed in 3.51.3
 * (backported to 3.50.7 and 3.44.6). Rust bundles SQLite >= 3.54.0 via libsqlite3-sys >= 0.39.0;
 * Node processes participating in multi-process WAL coexistence with toolroll-engine MUST also
 * bundle a patched SQLite version.
 */

type SqliteVersion = readonly [major: number, minor: number, patch: number];

function parseSqliteVersion(raw: string | undefined): SqliteVersion | null {
  if (typeof raw !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `raw` is a SQLite version patched against the WAL-reset corruption bug (>= 3.51.3, 3.50.7+, or 3.44.6+). */
export function isPatchedNodeSqlite(raw: string | null | undefined): boolean {
  const parsed = parseSqliteVersion(raw ?? undefined);
  if (parsed === null) return false;
  const [major, minor, patch] = parsed;
  if (major > 3) return true;
  if (major < 3) return false;
  if (minor > 51) return true;
  if (minor === 51) return patch >= 3;
  if (minor === 50) return patch >= 7;
  if (minor === 44) return patch >= 6;
  return false;
}

/** Guidance message when Node's bundled SQLite is unpatched for multi-process WAL coexistence. */
export function nodeSqliteCoexistenceProblem(
  sqliteVersion: string | null | undefined = (process.versions as { sqlite?: string }).sqlite,
  nodeVersion: string = process.versions.node,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (isPatchedNodeSqlite(sqliteVersion)) return null;
  const how = platform === "darwin"
    ? "Upgrade Node (e.g. `brew upgrade node` for Node 26+, or Node >= 22.23.0 / >= 24.22.0)."
    : "Upgrade Node to >= 22.23.0, >= 24.22.0, or >= 26.x.";
  return `Refusing multi-process WAL coexistence with toolroll-engine: this Node (${nodeVersion}) bundles unpatched SQLite ${sqliteVersion ?? "unknown"} (affected by SQLite's WAL-reset bug; requires >= 3.51.3 or >= 3.50.7). ${how}`;
}

/** Throws if the running Node runtime bundles an unpatched SQLite version. */
export function assertPatchedNodeSqliteForCoexistence(
  sqliteVersion: string | undefined = (process.versions as { sqlite?: string }).sqlite,
  nodeVersion: string = process.versions.node,
  platform: NodeJS.Platform = process.platform,
): void {
  const problem = nodeSqliteCoexistenceProblem(sqliteVersion, nodeVersion, platform);
  if (problem !== null) throw new Error(problem);
}
