/** Nightly only. Run the release check on the exact checkout, with no installed
 * runtime, account, credentials or database from the host. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { assertIsolated, isolatedEnvironment, personHomes } from "../scripts/isolated-env.mjs";
import { parseHandshake } from "../scripts/release-check.mjs";

const sha = process.env["GITHUB_SHA"];
assert(sha && /^[a-f0-9]{40}$/.test(sha) && process.env["GITHUB_REF"] === "refs/heads/main");
const root = realpathSync(mkdtempSync(join(tmpdir(), "nightly-")));
const homes = personHomes();
try {
  const { env } = isolatedEnvironment({ root, set: { TOOLROLL_NO_PLAN_PROBE: "1", TOOLROLL_NO_TASK_CLASSIFIER: "1" } });
  // deploy-check resolves the pinned compiler and the offline registry before
  // constructing its own isolated environment and Seatbelt profile.
  const rust = {
    RUSTUP_HOME: process.env["RUSTUP_HOME"] || join(homedir(), ".rustup"),
    CARGO_HOME: process.env["CARGO_HOME"] || join(homedir(), ".cargo"),
  };
  assertIsolated(env, { root, homes });
  // Keep Node's native environment object. Replacing it leaves os.homedir()
  // pointing at the runner's actual home when the Git guards create views.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  assert.equal(realpathSync(homedir()), env["HOME"]);
  assert.equal(realpathSync(tmpdir()), env["TMPDIR"]);
  const { rehearseMain } = await import("./main-release-rehearsal.js");
  await rehearseMain(realpathSync(process.cwd()), sha, attempt => {
    // A missing or unreadable handshake would start an ordinary full release check.
    const handshake = parseHandshake(attempt.stdin);
    assert.equal(handshake?.mode, "deploy");
    // Never the upgrade path: it installs old releases from npm, on a Node version they accept (upgrade-path.yml).
    assert.deepEqual(handshake.owed, ["build", "rehearsal"]);
    const childEnv = { ...env, ...rust };
    assertIsolated(childEnv, { root, homes });
    const ran = spawnSync(process.execPath, ["scripts/release-check.mjs", "--full"], {
      env: childEnv, input: attempt.stdin, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
    });
    if (ran.error) throw ran.error;
    if (ran.status !== 0) throw new Error(`Deploy check failed (${ran.signal ?? ran.status})\n${ran.stdout.slice(-4000)}`);
    return { exitCode: ran.status, stdout: ran.stdout };
  });
  console.log("Rehearsal passed. Deployment and publication were simulated.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
