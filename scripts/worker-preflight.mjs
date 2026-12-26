#!/usr/bin/env node
// This check catches mistakes and proves nothing about a hostile checkout.
import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gitExecutable, repositoryView, SAFE_GIT_BASE } from "./deploy-git.mjs";
import { onPath } from "./isolated-env.mjs";

const usage = `node scripts/worker-preflight.mjs --branch <name> [--root <folder>] [--base <full-commit>] [--agent codex|claude] [--min-free-gib <integer>] [--json]
Run the trusted script in the assigned Toolroll worktree. Defaults to the script's checkout, Codex and 2 GiB free.
Checks sign-in and test tools without running tests or a model. Exit 0 ready, 1 blocked, 2 invalid arguments.`;
const checks = [];
const check = (id, ok, message) => checks.push(ok ? { id, ok: true } : { id, ok: false, message });
function finish(code, message) {
  process.exitCode = code;
  if (process.argv.slice(2).includes("--json")) console.log(JSON.stringify({ ok: code === 0, checks, message }));
  else console.log(message ?? (code === 0 ? "Worker ready." : checks.filter(row => !row.ok).map(row => row.message).join("\n")));
}

function readable(path, mode = constants.R_OK) {
  try { accessSync(path, mode); return statSync(path).isFile(); } catch { return false; }
}

function inspectGit(root, branch, base) {
  const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" };
  const git = gitExecutable(env);
  const view = repositoryView(["-C", root], git);
  try {
    const dot = join(root, ".git"), linked = lstatSync(dot).isFile();
    const admin = linked ? resolve(root, readFileSync(dot, "utf8").trim().slice("gitdir: ".length)) : dot;
    if (linked && realpathSync(resolve(admin, readFileSync(join(admin, "gitdir"), "utf8").trim())) !== dot) throw Error();
    const index = join(admin, "index");
    if (!lstatSync(index).isFile()) throw Error();
    const exclude = join(linked ? resolve(admin, "../..") : admin, "info/exclude");
    const result = spawnSync(git, [...SAFE_GIT_BASE, "--no-optional-locks", "--git-dir", view.dir, "--work-tree", root,
      "-c", `core.excludesFile=${exclude}`, "status", "--porcelain=v2", "--branch", "--ignore-submodules=all", "-z"], {
      cwd: root, env: { ...env, HOME: view.dir, GIT_INDEX_FILE: index }, encoding: "utf8", timeout: 1500, killSignal: "SIGKILL",
    });
    if (result.status !== 0 || result.stderr.split("\n").some(line => line && !line.includes("couldn't get path of DARWIN_USER_TEMP_DIR"))) throw Error();
    const [oid, head, ...changes] = result.stdout.split("\0");
    if (!/^# branch\.oid (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) || !head?.startsWith("# branch.head ")) throw Error();
    check("branch", head !== "# branch.head (detached)" && head === `# branch.head ${branch}`, "Switch to the assigned branch.");
    if (base) check("base", oid === `# branch.oid ${base}`, "Check the starting commit against the assignment.");
    check("tree", !changes.some(Boolean), "Review pending changes with git status before dispatch.");
  } finally { view.dispose(); }
}

async function signIn(agent) {
  (await import("tsx/esm/api")).register({ tsconfig: false });
  const { statusProbe, BACKGROUND_STATUS_TIMEOUT_MS } = await import("../src/status-probe.ts");
  const { signInFacts } = await import("../src/provider-connection.ts");
  const deadline = Math.min(Math.floor(performance.timeOrigin) + 4500, Date.now() + BACKGROUND_STATUS_TIMEOUT_MS);
  const result = await statusProbe({ deadline })(agent, agent === "codex" ? ["login", "status"] : ["auth", "status", "--json"]);
  return result.timedOut ? "timeout" : signInFacts(agent, result).state;
}

async function main() {
  const string = { type: "string" };
  const { tokens, values } = parseArgs({ tokens: true, options: { branch: string, root: string, base: string, agent: string,
    "min-free-gib": string, json: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  const { branch, root: folder = resolve(import.meta.dirname, ".."), base, agent = "codex", "min-free-gib": min = "2", help } = values;
  if (tokens.length !== Object.keys(values).length) return finish(2, usage);
  if (help) return finish(0, usage);
  if (!branch || !folder || !["codex", "claude"].includes(agent) || !/^[1-9]\d*$/.test(min) || !Number.isSafeInteger(Number(min))
    || (base !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base))) return finish(2, usage);

  let root, manifest;
  try {
    root = realpathSync.native(folder);
    const path = join(root, "package.json"), info = lstatSync(path);
    if (root !== realpathSync(process.cwd()) || !info.isFile() || info.size > 1024 * 1024) throw Error();
    manifest = JSON.parse(readFileSync(path, "utf8"));
    if (manifest?.name !== "toolroll") throw Error();
  } catch { check("folder", false, "Open the assigned Toolroll worktree root."); return finish(1); }
  check("folder", true);
  try { inspectGit(root, branch, base); } catch { check("git", false, "Could not read the worktree. Check Git and the checkout."); }
  const required = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
  check("dependencies", required.length && required.every(name => /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)
    && readable(join(root, "node_modules", name, "package.json"))), "Install the project dependencies with npm ci.");
  const [major, minor] = process.versions.node.split(".").map(Number);
  check("checks", (major > 22 || (major === 22 && minor >= 20)) && ["node", "npm", "npx"].every(name => onPath(name, process.env.PATH))
    && ["tsc", "vitest"].every(name => readable(join(root, "node_modules/.bin", name), constants.R_OK | constants.X_OK))
    && ["tsconfig.json", "tsconfig.browser.json", "tsconfig.test.json", "vitest.config.ts"].every(name => readable(join(root, name)))
    && /^tsc\s+--noEmit\b/.test(manifest.scripts?.typecheck) && /^vitest\s+run\b/.test(manifest.scripts?.test),
    "Check Node 22.20 or later, npm, npx and the local TypeScript and Vitest setup.");
  try {
    const { bavail, bsize } = statfsSync(root, { bigint: true });
    check("disk", bavail * bsize >= BigInt(min) * 1024n ** 3n, `The worktree volume needs ${min} GiB free.`);
  } catch { check("disk", false, "Check free space on the worktree volume."); }
  if (checks.some(row => !row.ok)) return finish(1);
  const state = await signIn(agent).catch(() => "unverified");
  const login = agent === "codex" ? "codex login" : "claude auth login";
  check("sign-in", state === "connected", state === "signed-out" ? `Sign in with ${login}.`
    : state === "timeout" ? `The ${agent} sign-in check timed out. Try again.`
    : state === "not-installed" ? `Install ${agent} on PATH.` : `Could not confirm the ${agent} account. Check its installation and sign-in.`);
  finish(state === "connected" ? 0 : 1);
}
await main().catch(error => error.code?.startsWith("ERR_PARSE_ARGS_") ? finish(2, usage) : finish(1, "Could not finish the worker checks."));
