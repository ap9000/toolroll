#!/usr/bin/env node
// Run the trusted copy of this script from the worker's intended folder.
// Never echo paths, branch names, Git diagnostics or agent replies.
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { worktreeStatus } from "./deploy-git.mjs";
import { onPath } from "./isolated-env.mjs";

const usage = `node scripts/worker-preflight.mjs --branch <name> [--root <folder>] [--base <commit>]
  [--agent codex|claude] [--min-free-gib <integer>] [--json]
Run in the assigned Toolroll worktree. The expected folder defaults to the script's checkout.
Use a full commit ID to check the starting point. Defaults to Codex and 2 GiB free.
Checks local sign-in and test tools without running tests or a model.
Exit 0 ready, 1 blocked, 2 invalid arguments.`;
const args = process.argv.slice(2);
const json = args.includes("--json");
const checks = [];
function check(id, ok, message) {
  checks.push(ok ? { id, ok: true } : { id, ok: false, message });
}
function finish(code, message) {
  process.exitCode = code;
  if (json) console.log(JSON.stringify({ ok: code === 0, checks, ...(message ? { message } : {}) }));
  else console.log(message ?? (code === 0 ? "Worker ready." : checks.filter(row => !row.ok).map(row => row.message).join("\n")));
}

function options() {
  const string = { type: "string" };
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    branch: string, root: string, base: string, agent: string, "min-free-gib": string,
    json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (tokens.length !== Object.keys(values).length) throw Error();
  if (values.help) return values;
  const { branch, root = resolve(import.meta.dirname, ".."), base, agent = "codex", "min-free-gib": min = "2" } = values;
  if (!branch || !root || !["codex", "claude"].includes(agent) ||
      (base !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) ||
      !/^[1-9]\d*$/.test(min) || !Number.isSafeInteger(Number(min))) throw Error();
  return { branch, root, base, agent, min: Number(min) };
}

function readable(path, executable = false) {
  try {
    accessSync(path, constants.R_OK | (executable ? constants.X_OK : 0));
    return statSync(path).isFile();
  } catch { return false; }
}

function project(root) {
  try {
    if (realpathSync(root) !== realpathSync(process.cwd())) return null;
    const path = join(root, "package.json");
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 1024 * 1024) return null;
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    return manifest?.name === "toolroll" ? manifest : null;
  } catch { return null; }
}

function tools(root, manifest) {
  const required = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  const installed = required.length > 0 && required.every(name => /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)
    && readable(join(root, "node_modules", name, "package.json")));
  check("dependencies", installed, "Install the project dependencies with npm ci.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  const available = (major > 22 || (major === 22 && minor >= 20))
    && ["node", "npm", "npx"].every(name => onPath(name, process.env.PATH))
    && ["tsc", "vitest"].every(name => readable(join(root, "node_modules", ".bin", name), true))
    && ["tsconfig.json", "tsconfig.browser.json", "tsconfig.test.json", "vitest.config.ts"].every(name => readable(join(root, name)))
    && /^tsc\s+--noEmit\b/.test(manifest.scripts?.typecheck) && /^vitest\s+run\b/.test(manifest.scripts?.test);
  check("checks", available, "Check Node 22.20 or later, npm, npx and the local TypeScript and Vitest setup.");
}

async function signIn(agent) {
  // Use the same trusted launcher and account interpretation as Toolroll. Only
  // the subscription status commands are allowed, never a key test or a turn.
  const { register } = await import("tsx/esm/api");
  register({ tsconfig: false });
  const { statusProbe, BACKGROUND_STATUS_TIMEOUT_MS } = await import("../src/status-probe.ts");
  const { signInFacts } = await import("../src/provider-connection.ts");
  const deadline = Math.min(Math.floor(performance.timeOrigin) + 4500, Date.now() + BACKGROUND_STATUS_TIMEOUT_MS);
  const probe = statusProbe({ deadline });
  const argv = agent === "codex" ? ["login", "status"] : ["auth", "status", "--json"];
  const result = await probe(agent, argv);
  return result.timedOut ? "timeout" : signInFacts(agent, result).state;
}

async function main() {
  let input;
  try { input = options(); } catch { return finish(2, usage); }
  if (input.help) return finish(0, usage);
  const { root, branch, base, agent, min } = input;
  const manifest = project(root);
  check("folder", manifest !== null, "Open the assigned Toolroll worktree root.");
  if (!manifest) return finish(1);
  try {
    const status = worktreeStatus(realpathSync(root), Date.now() + 1500);
    check("branch", status.branch !== "(detached)" && status.branch === branch, "Switch to the assigned branch.");
    if (base) check("base", status.commit === base, "Check the starting commit against the assignment.");
    check("tree", status.clean, "Review pending changes with git status before dispatch.");
  } catch {
    check("git", false, "Could not read the worktree. Check Git and the checkout.");
  }
  tools(root, manifest);
  try {
    const { bavail, bsize } = statfsSync(root, { bigint: true });
    check("disk", bavail * bsize >= BigInt(min) * 1024n ** 3n, `The worktree volume needs ${min} GiB free.`);
  } catch { check("disk", false, "Check free space on the worktree volume."); }
  // Don't launch even a status command for a checkout that already failed.
  if (checks.some(row => !row.ok)) return finish(1);
  const state = await signIn(agent).catch(() => "unverified");
  const login = agent === "codex" ? "codex login" : "claude auth login";
  check("sign-in", state === "connected", state === "signed-out" ? `Sign in with ${login}.`
    : state === "timeout" ? `The ${agent} sign-in check timed out. Try again.`
    : state === "not-installed" ? `Install ${agent} on PATH.` : `Could not confirm the ${agent} account. Check its installation and sign-in.`);
  finish(state === "connected" ? 0 : 1);
}
await main().catch(() => finish(1, "Could not finish the worker checks."));
