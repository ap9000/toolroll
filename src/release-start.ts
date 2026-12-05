/**
 * Start a Toolroll release from the console or lead chat (plan-v2 §Slice B #4).
 *
 * Launches the running build's own `toolroll release` coordinator detached (just like `release-resume.ts`), so the
 * owner never opens a terminal. Starting a release only runs CI checks and files the release task/scope; approving
 * the release still requires the owner's live, exact-action passkey tap.
 */
import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENV_PREFIX, withoutLeadTokenEnv } from "./names.js";
import { projectName } from "./project.js";
import type { Store } from "./store.js";

/** Same strict MAJOR.MINOR.PATCH rule as `release-cli.ts` (kept local to avoid circular CLI contract imports). */
const STRICT_RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

function releaseBranchName(name: string): boolean {
  if (name === "" || name === "HEAD" || name.length > 255 || name.startsWith("-") || !/^[A-Za-z0-9._/-]+$/.test(name) || name.includes("..")) return false;
  return name.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock") && !part.endsWith("."));
}

function runningCliEntry(moduleFile: string = fileURLToPath(import.meta.url)): string | null {
  try {
    const folder = realpathSync(dirname(moduleFile));
    const cli = realpathSync(join(folder, "cli.js"));
    return dirname(cli) === folder && lstatSync(cli).isFile() ? cli : null;
  } catch {
    return null;
  }
}

export const RELEASE_START_ACTION = "release started";

export type ReleaseStartInput = {
  repo: string;
  actor: string;
  version?: string | null | undefined;
  branch?: string | null | undefined;
  full?: boolean | undefined;
  now?: Date | undefined;
};

export type ReleaseStartPlan = {
  args: string[];
  cwd: string;
  log: string;
  database: string;
  target: string;
};

export type ReleaseStartDeps = {
  cli?: string | null;
  stateDir?: string;
  start?: (plan: ReleaseStartPlan) => void;
};

export type ReleaseStartResult =
  | { ok: true; plan: ReleaseStartPlan; message: string }
  | { ok: false; status: number; message: string };

function startDetachedRelease(plan: ReleaseStartPlan, cli: string): void {
  mkdirSync(dirname(plan.log), { recursive: true, mode: 0o700 });
  const out = openSync(plan.log, "a", 0o600);
  try {
    const child = spawn(process.execPath, [cli, ...plan.args], {
      cwd: plan.cwd,
      env: withoutLeadTokenEnv({ ...process.env, [`${ENV_PREFIX}DB`]: plan.database }),
      detached: true,
      stdio: ["ignore", out, out],
    });
    child.on("error", () => { /* journal and log keep any start failure */ });
    child.unref();
  } finally {
    closeSync(out);
  }
}

export function validateReleaseTarget(input: { version?: string | null | undefined; branch?: string | null | undefined }):
  | { ok: true; version: string | null; branch: string | null; target: string }
  | { ok: false; message: string } {
  const version = (input.version ?? "").trim() || null;
  const branch = (input.branch ?? "").trim() || null;
  if (version !== null && branch !== null) {
    return { ok: false, message: "Name either a release version or a branch, not both." };
  }
  if (version !== null && !STRICT_RELEASE_VERSION.test(version)) {
    return { ok: false, message: "Enter a release version like 1.2.3." };
  }
  if (branch !== null && !releaseBranchName(branch)) {
    return { ok: false, message: "Enter a valid git branch name." };
  }
  return { ok: true, version, branch, target: version ?? branch ?? "main" };
}

/**
 * Shared release-start action used by both the console (`POST /release/start`) and lead chat (`release_start`).
 * Re-proves approver standing and project access before launching `toolroll release` detached.
 */
export function startReleaseAction(
  store: Store,
  input: ReleaseStartInput,
  deps: ReleaseStartDeps = {},
): ReleaseStartResult {
  const now = input.now ?? new Date();
  const account = store.accountOf(input.actor);
  if (account === null || account.revokedAt !== null || account.role !== "approver") {
    return { ok: false, status: 403, message: "Only an active approver can start a release." };
  }
  if (!store.accountCanAccess(input.actor, input.repo)) {
    return { ok: false, status: 403, message: "That project is outside your access." };
  }
  const validated = validateReleaseTarget({ version: input.version, branch: input.branch });
  if (!validated.ok) return { ok: false, status: 400, message: validated.message };

  let realRepo: string;
  try {
    realRepo = realpathSync(input.repo);
    if (!statSync(realRepo).isDirectory()) return { ok: false, status: 409, message: "That project folder isn't available on this computer." };
  } catch {
    return { ok: false, status: 409, message: "That project folder isn't available on this computer." };
  }

  const database = store.databaseFile();
  if (deps.start === undefined && (database === null || database === "" || database === ":memory:")) {
    return { ok: false, status: 409, message: "Start release requires a saved Toolroll database on disk." };
  }
  const dbPath = database && database !== ":memory:" ? database : ":memory:";
  const stateDir = deps.stateDir ?? (dbPath !== ":memory:" ? dirname(realpathSync(dbPath)) : realRepo);
  const cli = deps.cli !== undefined ? deps.cli : runningCliEntry();
  if (deps.start === undefined && cli === null) {
    return { ok: false, status: 409, message: "This build's toolroll entry (cli.js) isn't beside it, so the release couldn't start." };
  }

  const args = [
    "release",
    ...(validated.branch !== null ? ["--branch", validated.branch] : validated.version !== null ? [validated.version] : []),
    "--repo",
    realRepo,
    ...(input.full === true ? ["--full"] : []),
  ];
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const log = join(stateDir, "releases", `start-${stamp}.log`);
  const plan: ReleaseStartPlan = { args, cwd: realRepo, log, database: dbPath, target: validated.target };

  try {
    if (deps.start !== undefined) deps.start(plan);
    else startDetachedRelease(plan, cli!);
  } catch (error) {
    return { ok: false, status: 500, message: error instanceof Error ? error.message : "The release couldn't start." };
  }

  store.recordAction({
    at: now.toISOString(),
    actor: input.actor,
    repo: input.repo,
    taskId: null,
    runId: null,
    source: "work",
    action: RELEASE_START_ACTION,
    outcome: validated.target,
    detail: `${projectName(input.repo)} · ${args.join(" ")}`,
  });
  store.bumpWake();

  return {
    ok: true,
    plan,
    message: `Started release ${validated.target} in ${projectName(input.repo)}. Checks run now; you'll get a passkey approval prompt once CI is ready.`,
  };
}
