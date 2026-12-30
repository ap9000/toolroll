/**
 * The shared world for end-to-end runs: a throwaway Toolroll — the
 * real CLI, the real console (`serve`) and the real worker loop (`watch`) —
 * against a real git repository, driven through a real browser. Nothing is
 * stubbed but, in a scripted run, the model; the database is read only as the
 * oracle.
 *
 * A run makes a world, runs named checks (each may need earlier ones), and
 * writes a report: `output/e2e/<name>-<time>/report.md`, with a screenshot of
 * every open page when a check fails. Its workspace is removed when it ends,
 * whatever the outcome, unless --keep.
 *
 * Options every run takes: --only <pattern> (just the checks whose names
 * match), --keep, --playwright <index.mjs>, --output <dir>, and:
 *
 *   --journeys scripted   the journeys that test Toolroll's own behaviour, with the
 *                         model scripted (scripts/fixtures/scripted-provider.mjs)
 *   --journeys real       the journeys that test the model integration, and what
 *                         they need, with real models
 *   --journeys all        every journey, with real models (the default; nightly)
 *   --list --json         the journeys, each with its mode, needs and groups; no world
 *
 * Every model call a run makes is in <output>/model-calls.jsonl, and the report
 * counts them: scripted, and real turns.
 */
import { once } from "node:events";
import { spawn, execFile, execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync, createWriteStream } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { countingProvider, scriptedProvider, turnsOf } from "./fixtures/scripted-provider.mjs";
import { makeTempRoot, removeRoot } from "./suite-lifecycle.mjs";
import { acceptedLine, assertIsolated, BUILT_NAMES, CREDENTIAL_NAME, isolatedEnvironment, JOURNEY_NAMES, openedLines, PASS_NAMES, personHomes, residueCheck, startupHook, validOverrides } from "./isolated-env.mjs";
import { result as checkResult } from "./check-results.mjs";
import { chromiumLaunchOptions } from "./chrome-launch.mjs";

// Every Toolroll an end-to-end run starts keeps tool secrets as files in its own temporary state folder, never in the
// person's login keychain (tool-secret-store.ts): the keychain is the person's, and a run's sign-ins are throwaway.
process.env.TOOLROLL_SECRET_STORE = "files";
// A journey's worker never sweeps the machine it runs on (src/storage-sweep.ts); set it to sweep on purpose.
process.env.TOOLROLL_STORAGE_SWEEP ??= "off";

export const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A real Codex build binds an actual model ID, never the lead UI's default sentinel. */
export function codexJourneyModel(requested, configured) {
  const model = requested ?? configured;
  if (typeof model !== "string" || model.trim() === "" || ["default", "inherit"].includes(model)) {
    throw new Error("Real Codex journeys need a model ID: pass --real-model or configure a model in Codex (default and inherit are not model IDs).");
  }
  return model;
}
const args = process.argv.slice(2);
export const flag = name => args.includes(name);
export const option = (name, fallback) => { const at = args.indexOf(name); return at === -1 ? fallback : args[at + 1]; };
// Asking for help must never start a run: with no --journeys, that is real models.
if ((process.argv[1] ?? "").endsWith("-e2e.mjs") && (flag("--help") || flag("-h"))) {
  for (const file of [process.argv[1], fileURLToPath(import.meta.url)]) console.log(/\/\*\*\n([\s\S]*?)\n \*\//.exec(readFileSync(file, "utf8"))?.[1].replace(/^ \* ?/gm, "") + "\n");
  process.exit(0);
}
export const sleep = ms => new Promise(done => setTimeout(done, ms));
/** Easy-start C2: a request made beside a page (page.request) carries that page's browser mutation key, which the
 * console delivered into its origin's localStorage at sign-in (a protected loopback install asks every mutation for it). */
export async function keyedHeaders(on, headers = {}) {
  const key = await on.evaluate(() => { try { return JSON.parse(localStorage.getItem("toolroll.key") || "null")?.key ?? null; } catch { return null; } }).catch(() => null);
  return typeof key === "string" ? { ...headers, "x-toolroll-key": key } : headers;
}
export const freePort = () => new Promise(done => { const server = createServer(); server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => done(port)); }); });

/**
 * The processes a run owns, by process group: every `serve`, `watch`, `up` and `demo` a journey starts runs in a group
 * of its own, and the whole group stops when the journey is done with it — passed, failed or timed out. The groups
 * still running are listed in <output>/processes.json, so a runner whose run was killed outright (no `finally` runs
 * then) stops them before it retries (e2e-parallel.mjs); whatever is left when this process exits is killed with it.
 */
const PROCESSES_FILE = "processes.json";
const owned = new Map();
let ownedFile = option("--output", null) === null ? null : join(resolve(option("--output", "")), PROCESSES_FILE);
function writeProcesses(file, entries) {
  const temp = file + "." + randomBytes(8).toString("hex");
  writeFileSync(temp, JSON.stringify(entries, null, 2) + "\n", { flag: "wx" });
  renameSync(temp, file);
}
function saveOwned() {
  if (ownedFile === null) return;
  mkdirSync(dirname(ownedFile), { recursive: true });
  writeProcesses(ownedFile, [...owned].map(([group, label]) => ({ group, label })));
}
export function processesIn(out) { ownedFile = join(out, PROCESSES_FILE); saveOwned(); }
/** Own a process group (a child spawned detached leads its own). */
export function own(group, label) { owned.set(group, label); saveOwned(); return group; }
/** spawn(), in a process group of its own that this run owns. */
// ------------------------------------------------------------------ every child's environment, checked

/** The person's homes, read when this file loads, before any world replaced this process's environment. */
const PERSON_HOMES = personHomes();
/** The run-owned roots of this run's worlds (a world, a newcomer's computer, a fresh install): a child's HOME must be in one. */
const worldRoots = new Set();
/** A real-model world's own children keep the person's home on purpose (the real CLIs sign in from it). */
let realModelHome = null;
const insideRoot = (path, root) => { let at = path; try { at = realpathSync(path); } catch { /* not there yet */ } return at === root || at.startsWith(`${root}/`); };
/** Registers a run-owned root whose processes `checkedEnv` accepts: their HOME, XDG folders and PATH inside it. */
export function ownRoot(root) { worldRoots.add(realpathSync(root)); }
/** The account's own home, by the password database: before any world exists, a child never gets it. */
const ACCOUNT_HOME = (() => { try { return realpathSync(userInfo().homedir); } catch { return null; } })();
/** The names a world's child may have without being given them per call (isolated-env.mjs). */
const CHILD_NAMES = new Set([...BUILT_NAMES, ...PASS_NAMES, ...JOURNEY_NAMES]);
/** A variable no child gets, from anywhere: a credential by its name, or a startup hook. */
const forbiddenVariable = (name, value) => name === "SSH_AUTH_SOCK" || CREDENTIAL_NAME.test(name) || startupHook(name, value);
/**
 * The ONE check of a child's environment, right before it starts (spawnOwned, world.cli, world.start, setup, the kit's
 * sqlite3, git and pgrep, and the journeys' direct launches): `base` with `overrides` on top. Every name must be one a
 * world's child has (CHILD_NAMES) or one this call gives on purpose (`overrides`); no override may restore a credential
 * or a startup hook, nor point HOME, PATH or an XDG folder outside the child's world; and the result must pass
 * assertIsolated against the world its HOME is in. A real-model world's own children keep the person's home on
 * purpose. Before any world exists (this kit's own unit tests), a child still never gets the account's own home, a
 * credential or a startup hook.
 * @param {NodeJS.ProcessEnv} [base]
 * @param {Record<string, string | undefined>} [overrides]
 * @returns {Record<string, string | undefined>}
 */
export function checkedEnv(base = process.env, overrides = {}) {
  const env = { ...base, ...overrides };
  for (const [name, value] of Object.entries(overrides)) if (value !== undefined && forbiddenVariable(name, value)) throw new Error(`refused: ${name} can't be given to a child (a credential or a startup hook)`);
  if (worldRoots.size === 0) {
    const home = (() => { try { return env.HOME === undefined ? null : realpathSync(env.HOME); } catch { return env.HOME; } })();
    if (home === null || home === ACCOUNT_HOME) throw new Error(`refused to start a child with HOME ${env.HOME ?? "unset"} before any world exists`);
    for (const [name, value] of Object.entries(env)) if (value !== undefined && forbiddenVariable(name, value)) throw new Error(`refused: ${name} can't reach a child`);
    return env;
  }
  if (realModelHome !== null && env.HOME === realModelHome) return env;
  const root = [...worldRoots].find(one => env.HOME !== undefined && insideRoot(env.HOME, one));
  if (root === undefined) throw new Error(`refused to start a child with HOME ${env.HOME ?? "unset"}: outside every world of this run`);
  if (env.TOOLROLL_SECRET_STORE !== "files") throw new Error("Refused to start a scripted child without TOOLROLL_SECRET_STORE set to files.");
  validOverrides(overrides, { root, tmp: base.TMPDIR ?? null });
  assertIsolated(env, { root, homes: PERSON_HOMES, names: [...CHILD_NAMES, ...Object.keys(overrides)] });
  return env;
}
/** A synthetic run never starts anything on 4180, the person's own console: refused outright. */
export function refusePort4180(argv) {
  const words = argv.map(String);
  if (words.some((one, index) => (one === "--port" && words[index + 1] === "4180") || /(^|\s)--port[ =]4180\b/.test(one))) throw new Error("refused: port 4180 is the person's own console");
  return argv;
}

export function spawnOwned(label, command, argv, options = {}) {
  const child = spawn(command, refusePort4180(argv), { ...options, env: checkedEnv(options.env ?? process.env), detached: true });
  if (child.pid !== undefined) own(child.pid, label);
  return child;
}
export const groupAlive = group => { try { process.kill(-group, 0); return true; } catch (error) { return error.code !== "ESRCH"; } };
const signalGroup = (group, signal) => { try { process.kill(-group, signal); } catch { /* already gone */ } };
// Check groups recovered from disk before the first signal. A group id can be reused.
async function stop(groups, graceMs, ours) {
  const signalled = groups.filter(group => groupAlive(group) && ours(group));
  for (const group of signalled) signalGroup(group, "SIGTERM");
  for (const [signal, ms] of [["SIGKILL", graceMs], [null, 5_000]]) {
    const deadline = Date.now() + ms;
    while (groups.some(groupAlive) && Date.now() < deadline) await sleep(100);
    // Still alive since the first signal, so still the group checked then, even if its leader has gone.
    if (signal !== null) for (const group of signalled) if (groupAlive(group)) signalGroup(group, signal);
  }
  return groups.filter(groupAlive);
}
/** Stop process groups, retaining any survivors for the exit handler and the parallel runner. */
export async function stopGroups(groups, { graceMs = 10_000 } = {}) {
  const left = await stop(groups, graceMs, group => owned.has(group));
  for (const group of groups) if (!left.includes(group)) owned.delete(group);
  saveOwned();
  if (left.length > 0) throw new Error(`process group${left.length === 1 ? "" : "s"} ${left.join(", ")} would not stop`);
}
/** Stop every group this run still owns. */
export const stopOwned = options => stopGroups([...owned.keys()], options);
process.on("exit", () => { for (const group of owned.keys()) signalGroup(group, "SIGKILL"); });
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));
/** For a runner: stop the groups a run left behind in <folder>/processes.json (it was killed, or crashed). Returns how many. */
export async function stopLeftovers(folder, keepRecord = false) {
  const file = join(folder, PROCESSES_FILE);
  let records;
  try {
    if (!lstatSync(file).isFile()) throw new Error("expected a regular file");
    records = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw new Error(`Cannot read ${file}`, { cause: error });
  }
  if (!Array.isArray(records) || records.some(row => !Number.isInteger(row?.group) || row.group <= 1 || row.group > 0x7fffffff)) {
    throw new Error(`Invalid process list in ${file}`);
  }
  const alive = [...new Set(records.map(one => one.group))].filter(groupAlive);
  if (alive.length) {
    // The parent runner has no journey HOME. Give pgrep its own, and never treat a failed lookup as ownership.
    const root = mkdtempSync(join(tmpdir(), "so-clean-"));
    try {
      const { env } = isolatedEnvironment({ root });
      const bin = join(here, "dist/bin.js").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const ours = group => {
        try {
          execFileSync("pgrep", ["-g", String(group), "-f", `(^|[[:space:]])${bin}([[:space:]]|$)`], { stdio: "ignore", env: checkedEnv(env) });
          return true;
        } catch { return false; }
      };
      const verified = alive.filter(ours);
      await stop(verified, 5_000, ours);
      const left = alive.filter(groupAlive);
      if (left.length) throw new Error(`Could not verify or stop process groups ${left.join(", ")}. See ${file}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  if (!keepRecord && records.length) writeProcesses(file, []);
  return alive.length;
}

/** Playwright is not a dependency: --playwright <index.mjs>, else a copy `npx playwright` left in the npm cache whose browser is downloaded, else an installed one. */
export async function loadPlaywright() {
  const given = option("--playwright", null);
  const cache = join(homedir(), ".npm/_npx");
  const cached = existsSync(cache) ? readdirSync(cache).map(one => join(cache, one, "node_modules/playwright/index.mjs")).filter(one => existsSync(one)) : [];
  for (const candidate of given === null ? [...cached, "playwright"] : [given]) {
    const loaded = await import(candidate).catch(() => null);
    if (loaded?.chromium !== undefined && existsSync(loaded.chromium.executablePath())) return loaded;
  }
  throw new Error("Needs Playwright and its browser: npx playwright install chromium, or pass --playwright <path to playwright/index.mjs>");
}

/** A check that can't run here (no Docker, say): skipped with the reason, never passed. */
export class Skip extends Error {}

/** Thrown from inside a wait when what it waits for can no longer happen (the planner gave up, say): it ends the wait at once. */
export class GiveUp extends Error {}

/** How long a wait on a real Claude turn may take: a slow turn, plus the worker's own retry of a failed one. */
export const REAL_TURN_MS = 300_000;

/** The first pause between a wait's tries, in ms: short enough to see a quick scripted change, long enough not to spin. */
export const POLL_FIRST_MS = 50;

/** The next pause after one of `pause` ms, growing 50, 150, 250 and doubling after that, never past `everyMs`. */
export function nextPollMs(pause, everyMs) {
  const grown = pause < 150 ? 150 : pause < 250 ? 250 : pause * 2;
  return Math.max(pause, Math.min(grown, everyMs));
}

/**
 * Wait until `test` answers something truthy. The pauses between tries start short (POLL_FIRST_MS) and grow toward
 * `everyMs`, which stays the longest pause: a scripted change that lands in tens of ms is seen soon after, and a long
 * wait still settles to one try every `everyMs`. A wait that runs out names what it waited for and
 * for how long, with the last error and, when `seen` is given, what it saw at the end (`seen` is read only then).
 * A release check caps every wait (TOOLROLL_RELEASE_SCRIPTED_TIMEOUT_SECONDS) unless `capped` is false: a wait whose
 * deadline is a fixed time the product itself sets (a schedule's next firing) can't be shortened.
 * @param {string} what
 * @param {() => unknown} test
 * @param {{ timeoutMs?: number, everyMs?: number, seen?: () => unknown, capped?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function until(what, test, { timeoutMs = 120_000, everyMs = 1500, seen, capped = true } = {}) {
  if (capped && process.env.TOOLROLL_RELEASE_SCRIPTED_TIMEOUT_SECONDS) {
    const seconds = Number(process.env.TOOLROLL_RELEASE_SCRIPTED_TIMEOUT_SECONDS);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("TOOLROLL_RELEASE_SCRIPTED_TIMEOUT_SECONDS must be positive");
    timeoutMs = Math.min(timeoutMs, seconds * 1000);
  }
  const deadline = Date.now() + timeoutMs;
  let last;
  let pause = Math.min(POLL_FIRST_MS, everyMs);
  while (Date.now() < deadline) {
    try { last = await test(); if (last) return last; } catch (error) { if (error instanceof GiveUp) throw new Error(`Gave up waiting for ${what}: ${error.message}`); last = error; }
    await sleep(Math.min(pause, Math.max(0, deadline - Date.now()))); // guard: bound pause between tries of a wait on a fact, capped by everyMs and the deadline
    pause = nextPollMs(pause, everyMs);
  }
  const saw = await sawLine(seen);
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}${last instanceof Error ? ` (last error: ${last.message})` : ""}${saw}`);
}

/** What a wait last saw, on the failure's own line: a report shows only the first line of an error. */
async function sawLine(seen) {
  if (seen === undefined) return "";
  try { return ` — saw: ${String(await seen()).trim().replace(/\s*\n\s*/g, " | ")}`; } catch (error) { return ` — couldn't read what it saw: ${error.message}`; }
}

/** A Playwright locator's wait, named: when it runs out, the failure says what it waited for and for how long, not only the selector.
 * @param {{ waitFor: (options: { timeout: number, state?: string }) => Promise<unknown> }} locator
 * @param {string} what
 * @param {{ timeoutMs?: number, state?: string, seen?: () => string }} [options]
 */
export async function waitFor(locator, what, { timeoutMs = 30_000, state = "visible", seen } = {}) {
  try {
    return await locator.waitFor({ timeout: timeoutMs, state });
  } catch (error) {
    if (error?.name !== "TimeoutError" && !/Timeout \d+ms exceeded/.test(String(error?.message))) throw error;
    const saw = await sawLine(seen);
    throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s waiting for ${what}${saw}`);
  }
}

const detailPaths = {
  flow: /^\/flows\/([1-9]\d*)$/,
  task: /^\/t\/([^/]+)$/,
  subagent: /^\/settings\/lead\/subagents\/([1-9]\d*)$/,
};

export function taskIdAt(url) {
  return detailPaths.task.exec(url.pathname)?.[1] ?? null;
}

// A native form can navigate to a refusal at its own URL. Only its destination identifies the new record.
export async function clickForId(page, kind, button) {
  const { origin } = new URL(page.url());
  const detail = url => url.origin === origin && detailPaths[kind].test(url.pathname);
  await Promise.all([page.waitForURL(detail), button.click()]);
  const opened = new URL(page.url());
  const id = opened.origin === origin && detailPaths[kind].exec(opened.pathname)?.[1];
  if (!id) throw Error(`Expected a new ${kind}, opened ${opened.pathname}`);
  return id;
}

export async function createGalleryFlow(page) {
  // In these loopback worlds the form paints before the listener that supplies its key.
  await page.waitForFunction(() => typeof window.soKeyHeaders === "function");
  const button = page.locator('form[data-gallery-use] button[value="create"]:visible, button[form="fl-use-form"][value="create"]:visible');
  return Number(await clickForId(page, "flow", button));
}

// The task's address keeps its family ID. Only the version in the redirect identifies this revision.
export async function sendBackRevision(page, previous, options = {}) {
  const before = new URL(page.url());
  const isRevision = url => {
    const version = url.searchParams.get("version");
    return url.origin === before.origin && url.pathname === before.pathname && taskIdAt(url) !== null
      && !!version && version !== previous && version !== before.searchParams.get("version");
  };
  await Promise.all([
    page.waitForURL(isRevision, options),
    page.locator("button[data-request-changes]").click(),
  ]);
  const after = new URL(page.url());
  if (!isRevision(after)) throw Error(`Send back didn't open a new revision of ${previous}`);
  return after.searchParams.get("version");
}

/** Pages that already listen for the workspace's own "rendered" event (set once per page, kept across its loads). */
const listening = new WeakSet();
/**
 * Wait until the page's own script has drawn it (app.tsx dispatches standing-orders:workspace-rendered once hydrated):
 * a menu, popover or keyboard shortcut is that script, so pressing it before then does nothing on a slow runner.
 * Call `watchHydration` before the load, then `untilHydrated` after it.
 */
export async function watchHydration(page) {
  if (listening.has(page)) { await page.evaluate(() => { globalThis.__soRendered = false; }).catch(() => undefined); return; }
  listening.add(page);
  await page.addInitScript(() => { globalThis.__soRendered = false; addEventListener("standing-orders:workspace-rendered", () => { globalThis.__soRendered = true; }); });
}
export async function untilHydrated(page, timeoutMs = 30_000) {
  await page.waitForFunction(() => globalThis.__soRendered === true, null, { timeout: timeoutMs });
}
/** Settle finite page animations (bounded at 1.5 s), capture a viewport screenshot into `outDir`, and optionally copy it to `shotsDir`. */
export async function saveShot(on, name, outDir, shotsDir) {
  await on.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity).map(a => a.finished.catch(() => undefined))),
    new Promise(done => setTimeout(done, 1500)), // guard: bound animation settle ceiling
  ])).catch(() => undefined);
  const outPath = join(outDir, `${name}.png`);
  await on.screenshot({ path: outPath, fullPage: false });
  if (shotsDir !== null) copyFileSync(outPath, join(shotsDir, `${name}.png`));
  return outPath;
}

/** Fail if the document overflows the viewport horizontally (allowing a 1px sub-pixel tolerance). */
export async function assertNoHorizontalOverflow(on, label) {
  const dims = await on.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  if (dims.scrollWidth > dims.clientWidth + 1) {
    throw new Error(`${label}: horizontal overflow (${dims.scrollWidth}px > ${dims.clientWidth}px)`);
  }
}

/** page.goto, where the open page may load itself again at the same moment (a live task page does once its plan is
 * ready): that calls this visit off, so it is made once more. Waiting for a load instead isn't enough: the page being
 * left has already loaded, so the wait ends at once and the journey goes on in a page that is about to be replaced. */
export async function gotoSettled(page, url, options) {
  try { return await page.goto(url, options); }
  catch (error) {
    // Which of the two Chromium says depends on how far the visit had got.
    if (!/interrupted by another navigation|net::ERR_ABORTED/.test(String(error?.message ?? error))) throw error;
    return page.goto(url, options);
  }
}

/**
 * Save a kit settings section (form.k-sform, settings-kit.ts kitSectionForm) the way a person does: press its Save
 * (or `button`), type the password in the popover when it asks for one, confirm, and wait for the page the server
 * answered with. A settings section whose fields didn't change has nothing to save: answers false and posts nothing.
 */
export async function kitSave(page, form, { password = null, button = null, timeoutMs = 30_000 } = {}) {
  await form.waitFor({ state: "attached", timeout: timeoutMs });
  if (button === null && await form.evaluate(el => el.hasAttribute("data-k-gate") && !el.hasAttribute("data-dirty"))) return false;
  const id = await form.getAttribute("id");
  const press = button ?? form.locator("[data-k-save]").last();
  const before = page.url();
  // The new document's load: a save that lands on the page already open first sets its #anchor (a same-document
  // navigation) and then loads the page again, so a navigation event alone can come before the page is there.
  const landed = page.waitForEvent("load", { timeout: timeoutMs });
  await press.click();
  const pop = page.locator(`#${id}-pop`);
  const asked = await pop.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false);
  if (asked) {
    if (password === null) throw new Error(`${id} asked for a password and none was given`);
    await pop.locator('input[type="password"]').first().fill(password);
    await pop.locator("[data-k-sconfirm]").click();
  }
  // The page the server answered with, or a refusal shown beside Save (the page stays).
  const refusal = form.locator(".k-ssave-err [role=alert]");
  const outcome = await Promise.race([landed.then(() => "landed"), refusal.waitFor({ state: "visible", timeout: timeoutMs }).then(() => "refused")]);
  if (outcome === "refused") { landed.catch(() => undefined); throw new Error(`${id} was refused: ${await refusal.innerText()} (on ${before})`); }
  await page.waitForLoadState("load");
  return true;
}

/**
 * Make the world: a repository with a passing test, two approvers (alex and
 * sam), a registered runner, Claude as every phase, `npm test` as the
 * project's check; the console and the worker started; alex signed in.
 */
/** Chromium can skip a cross-page fade when the next page opts out. The workspace settles the promises it receives
 * (browser-shell.ts, app.tsx), but a page such as the key's delivery page runs only its own script (mutation-key.ts).
 * It is cosmetic: only this skip is ignored, and every other browser error still fails "No browser errors on any page". */
export const SKIPPED_FADE = /Transition was aborted because of invalid state/;
/** The check every run ends with. */
export const BROWSER_CHECK = "No browser errors on any page";
/** The check a scripted run also ends with: every model call it made had a scripted answer. */
const PROVIDER_CHECK = "Every model call was scripted";
const ISOLATION_CHECK = "Residue check: no trace of this run in the person's home, no real model turn";

/**
 * Every journey says what it tests. SCRIPTED: Toolroll's own behaviour (approvals, results, flows moving cards, chat
 * buttons, storage), with the model scripted (scripts/fixtures/scripted-provider.mjs). REAL_MODEL: the model
 * integration itself (the lead's real turns, the planner and builder protocols, the classifier), with real models.
 */
export const SCRIPTED = "scripted", REAL_MODEL = "real-model";
const MODES = [SCRIPTED, REAL_MODEL];
/**
 * Which journeys a run takes (--journeys): "scripted" runs the scripted ones against the scripted provider; "real"
 * runs the real-model ones, and the journeys they need, with real models; "all" (the default) runs every journey
 * with real models, as the nightly journeys do.
 */
const JOURNEYS = ["scripted", "real", "all"];

/** A group's line in `--groups --json`: how many journeys it has, how many of them are real-model, and how many scripted
 * ones are its own (not shared with another group, as a first-run setup is): a scripted run of a group with none of
 * its own would only repeat what other groups run. */
export const groupList = groups => Object.entries(groups).map(([name, one]) => ({ name, journeys: one.journeys, scripted: one.journeys - (one.real ?? 0), ownScripted: one.journeys - (one.real ?? 0) - (one.shared ?? 0), real: one.real ?? 0, about: one.about }));

/**
 * What is wrong with a script's journeys, as declared in order (each { name, needs, mode, groups }) against its
 * GROUPS: an untagged journey, a need that isn't declared before it or isn't in each of its groups, a scripted journey
 * that needs a real-model one (a scripted run couldn't run it), a group no journey is in, or counts GROUPS gets wrong.
 */
export function catalogueProblems(catalogue, groups) {
  const problems = [], seen = new Map();
  for (const one of catalogue) {
    if (!MODES.includes(one.mode)) problems.push(`"${one.name}" doesn't say whether it is ${MODES.join(" or ")}`);
    if (seen.has(one.name)) problems.push(`"${one.name}" is declared twice`);
    for (const group of one.groups) if (!(group in groups)) problems.push(`"${one.name}" is in group ${group}, which GROUPS doesn't list`);
    for (const need of one.needs) {
      const earlier = seen.get(need);
      if (earlier === undefined) problems.push(`"${one.name}" needs "${need}", which isn't a journey declared before it`);
      else if (!one.groups.every(group => earlier.groups.includes(group))) problems.push(`"${one.name}" needs "${need}" from another group`);
      else if (one.mode === SCRIPTED && earlier.mode === REAL_MODEL) problems.push(`"${one.name}" is scripted but needs the real-model "${need}"`);
    }
    seen.set(one.name, one);
  }
  for (const [name, group] of Object.entries(groups)) {
    const mine = catalogue.filter(one => one.groups.includes(name));
    if (mine.length === 0) problems.push(`group ${name} has no journeys`);
    else if (mine.length !== group.journeys || mine.filter(one => one.mode === REAL_MODEL).length !== (group.real ?? 0)) problems.push(`group ${name} has ${mine.length} journeys (${mine.filter(one => one.mode === REAL_MODEL).length} real-model), not the ${group.journeys} (${group.real ?? 0} real-model) GROUPS lists`);
    else if (mine.filter(one => one.mode === SCRIPTED && one.groups.length > 1).length !== (group.shared ?? 0)) problems.push(`group ${name} shares ${mine.filter(one => one.mode === SCRIPTED && one.groups.length > 1).length} scripted journeys with other groups, not the ${group.shared ?? 0} GROUPS lists`);
  }
  return problems;
}

/**
 * The journeys a run takes from `catalogue` (in a group's order): every one matching --only for "all"; the scripted
 * ones matching it for "scripted"; for "real", the real-model ones matching it and everything they need.
 * @param {{ name: string, mode?: string }[]} catalogue
 * @param {{ journeys?: string, only?: RegExp | null }} [options]
 */
export function selectJourneys(catalogue, { journeys = "all", only = null } = {}) {
  const matched = one => only === null || only.test(one.name);
  if (journeys === "all") return new Set(catalogue.filter(matched).map(one => one.name));
  if (journeys === "scripted") return new Set(catalogue.filter(one => one.mode === SCRIPTED && matched(one)).map(one => one.name));
  const chosen = new Set(catalogue.filter(one => one.mode === REAL_MODEL && matched(one)).map(one => one.name));
  for (const one of [...catalogue].reverse()) if (chosen.has(one.name)) for (const need of one.needs) chosen.add(need);
  return chosen;
}

/** The journeys a script declares, without a world (--list --json): each one's name, needs, mode and groups. Ends
 * the run with the list on stdout, or the catalogue's problems on stderr and exit 1. */
function listOnly(groups) {
  const catalogue = [];
  const declare = (title, needs, body, { mode, groups: in_ = [] } = {}) => { catalogue.push({ name: title, needs, mode, groups: in_ }); return true; };
  const finish = () => {
    const problems = catalogueProblems(catalogue, groups);
    if (problems.length > 0) { console.error(problems.join("\n")); process.exitCode = 1; return; }
    const wanted = option("--group", null);
    console.log(JSON.stringify(wanted === null ? catalogue : catalogue.filter(one => one.groups.includes(wanted))));
  };
  const nothing = () => { throw new Error("a journey's body ran while listing"); };
  return { listing: true, check: declare, finish, script: () => [], say: () => undefined, page: null, cli: nothing, rows: nothing, sql: nothing };
}

/** The journeys a real-model run takes: from this script's own list (--list), the real-model ones and what they need. */
function realSelection(only) {
  const argv = [process.argv[1], "--list", "--json", ...(option("--group", null) === null ? [] : ["--group", option("--group", null)])];
  const catalogue = JSON.parse(execFileSync(process.execPath, argv, { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "inherit"] }));
  return selectJourneys(catalogue, { journeys: "real", only });
}

/** Whether this runs inside a macOS sandbox (the plane's check fence), where no new sandbox can be made. */
export function insideFence() {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) return false;
  // A deny-by-default profile, as the plane's own are: an allow-by-default one still nests inside some sandboxes.
  try { execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(deny default)(allow process-exec)(allow process-fork)(allow file-read*)(allow sysctl-read)(allow mach-lookup)", "/usr/bin/true"], { stdio: "ignore", timeout: 10_000 }); return false; } catch { return true; }
}

const SEEDED_WORLD_MANIFEST = "seeded-world.json";

/** Matches src/store.ts setVerifyCommand digest calculation so rewritten verify_command rows stay valid. */
function verifyCommandDigest(repo, command, timeoutMs, recoverySetupDigest = null) {
  const legacyDigest = createHash("sha256")
    .update(`${repo}\0${command}\0${timeoutMs}`, "utf8")
    .digest("hex")
    .slice(0, 16);
  return recoverySetupDigest === null || recoverySetupDigest === undefined
    ? legacyDigest
    : createHash("sha256")
        .update(`${legacyDigest}:recovery-setup:${recoverySetupDigest}`, "utf8")
        .digest("hex")
        .slice(0, 16);
}

/** Initialize the throwaway git repository shared by E2E worlds. */
function initBaseRepo(repo, { seed = null, env }) {
  execFileSync("git", ["init", "-q", "-b", "main", repo], { env });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "shop", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "src/math.js"), "export const add = (a, b) => a + b;\n");
  writeFileSync(join(repo, "test/math.test.js"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\n\ntest('adds', () => assert.equal(add(2, 3), 5));\n");
  seed?.(repo);
  // The project's own commit identity, as a person's git has one: a build's commit (builder.ts) needs one, and a fresh
  // Linux machine (a hosted CI runner) has none of its own to fall back on, where macOS makes one up from the host name.
  execFileSync("git", ["-C", repo, "config", "user.name", "E2E"], { env });
  execFileSync("git", ["-C", repo, "config", "user.email", "e2e@example.invalid"], { env });
  execFileSync("git", ["-C", repo, "add", "."], { env });
  // No background maintenance: its lock can vanish while the template folder is copied.
  execFileSync("git", ["-C", repo, "-c", "maintenance.auto=false", "commit", "-qm", "seed"], { env });
}

/** Seed approvers, phase configs, runner registration, and verify command into a fresh SQLite DB. */
async function seedWorldState({ bin, repo, state, db, agentProvider, agentModel, env }) {
  const passwords = { alex: `alex-${randomBytes(8).toString("hex")}`, sam: `sam-${randomBytes(8).toString("hex")}` };
  const auth = ["--as", "alex", "--token", passwords.alex];
  const cliSync = argv => {
    try {
      const stdout = execFileSync(process.execPath, refusePort4180([bin, ...argv, "--db", db, "--json"]), {
        encoding: "utf8", env: { ...env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000,
      });
      return JSON.parse(stdout);
    } catch (error) {
      throw new Error(`standing-orders ${argv.join(" ")}: ${(error.stdout ?? "") + (error.stderr ?? "")}`.slice(0, 2000));
    }
  };
  const setup = argv => new Promise((done, fail) => execFile(process.execPath, refusePort4180([bin, ...argv, "--db", db, "--json"]), {
    encoding: "utf8", env: { ...env, NODE_OPTIONS: "" }, timeout: 180_000,
  }, (error, stdout, stderr) => error ? fail(new Error(`standing-orders ${argv.join(" ")}: ${(stdout ?? "") + (stderr ?? "")}`.slice(0, 2000))) : done(JSON.parse(stdout))));
  // The first command makes the database; the rest of the setup is independent, so it runs at once (each command is a
  // node start of about half a second; SQLite's busy wait orders their writes).
  cliSync(["approver", "add", "alex", "--password", passwords.alex]);
  // Inside the plane's macOS check fence nothing can create a sandbox, so this throwaway plane lets its agents run
  // unconfined there: they stay inside the check's own sandbox. Never outside that fence.
  if (insideFence()) cliSync(["config", "unconfined-agents", "allow", ...auth]);
  // Repair is bound to the builder's provider. Change the builder first, before parallel independent phase setup.
  const phases = async () => {
    await setup(["config", "set", "build", "--provider", agentProvider, "--model", agentModel, ...auth]);
    return Promise.all(["plan", "repair", "review"].map(phase => setup(["config", "set", phase, "--provider", agentProvider, "--model", agentModel, ...auth])));
  };
  const [runner] = await Promise.all([
    setup(["runner", "register", "worker", "--repo", repo, ...auth]),
    setup(["approver", "add", "sam", "--password", passwords.sam, ...auth]),
    phases(),
    setup(["verify", "set", "--repo", repo, "--command", "npm test", "--timeout-seconds", "120", "--yes", ...auth]),
  ]);
  writeFileSync(join(state, "runner-token"), runner.token, { mode: 0o600 });
  return { passwords, auth, runnerToken: runner.token };
}

/**
 * Resolve the coding agent provider and model for a world run.
 * @param {{ journeys?: string, realProvider?: string, realModel?: string | null }} [options]
 * @returns {Promise<{ agentProvider: string, agentModel: string }>}
 */
export async function resolveWorldAgent({ journeys = "all", realProvider = "codex", realModel = null } = {}) {
  if (realProvider !== "codex" && realProvider !== "claude") throw new Error("--real-provider takes codex or claude");
  const mode = journeys === "scripted" ? "scripted" : "real";
  const agentProvider = mode === "scripted" ? "claude" : realProvider;
  let agentModel = "sonnet";
  if (mode === "real") {
    if (agentProvider === "codex") {
      // Read only the existing model preference on the intentional real-provider road. The helper returns
      // model/effort, never credentials; scripted worlds do not inspect the person's configuration.
      const { codexDefaults, codexHomeDir } = await import("../dist/provider-home.js");
      agentModel = codexJourneyModel(realModel, realModel === null ? codexDefaults(codexHomeDir(process.env, homedir())).model : undefined);
    } else agentModel = realModel ?? "sonnet";
  }
  return { agentProvider, agentModel };
}

/**
 * Build one seeded template world (repo, config, signed-in scripted provider, SQLite DB) once per parallel run so
 * each group can copy it into its own isolated root instead of repeating CLI/DB setup. Never mutates process.env.
 */
export async function createSeededWorld({ agentProvider = "claude", agentModel = "sonnet", keep = false, bin = join(here, "dist/bin.js") } = {}) {
  if (!existsSync(bin)) throw new Error("Build first: npm run build");
  // Cleanup takes the name makeTempRoot recorded; on macOS the real path differs (/var is a link to /private/var).
  const made = makeTempRoot("so-e2e-template-", { keep });
  const root = realpathSync(made);
  const repo = join(root, "shop"), state = join(root, "state"), db = join(state, "orders.db"), config = join(root, "config");
  mkdirSync(repo); mkdirSync(state); mkdirSync(config);
  const provider = scriptedProvider(join(root, "provider"));
  const isolation = isolatedEnvironment({
    root,
    first: [provider.bin],
    set: { XDG_CONFIG_HOME: config },
  });
  assertIsolated(isolation.env, { root, homes: PERSON_HOMES });
  initBaseRepo(repo, { env: isolation.env });
  const { passwords } = await seedWorldState({ bin, repo, state, db, agentProvider, agentModel, env: isolation.env });
  // Flush WAL into the main DB file so each group copies a single self-contained SQLite file.
  const conn = new DatabaseSync(db);
  try {
    conn.exec("PRAGMA busy_timeout = 15000;");
    conn.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    conn.close();
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(`${db}${suffix}`, { force: true });
  const manifestPath = join(root, SEEDED_WORLD_MANIFEST);
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    root,
    repo,
    agentProvider,
    agentModel,
    insideFence: insideFence(),
    passwords,
  }, null, 2) + "\n", { mode: 0o600 });
  return { root, repo, state, db, manifestPath, agentProvider, agentModel, cleanup: () => removeRoot(made) };
}

/**
 * Copy a seeded template world into a group's own isolated root and rewrite every template path embedded in SQLite
 * (runner.repos and verify_command.{repo, digest}) so zero stale template paths leak into the copy.
 * Returns null if the template is missing or incompatible with the requested agent config.
 */
/**
 * @param {string | null | undefined} templateDir
 * @param {{ root: string, repo: string, state: string, db: string, seed?: ((repo: string) => void) | null | undefined, agentProvider: string, agentModel: string, env: NodeJS.ProcessEnv }} copy
 * @returns {{ passwords: Record<string, string>, auth: string[] } | null}
 */
export function copySeededWorld(templateDir, { root, repo, state, db, seed = null, agentProvider, agentModel, env }) {
  if (!templateDir || !existsSync(templateDir)) return null;
  const templateRoot = realpathSync(templateDir);
  const manifestPath = join(templateRoot, SEEDED_WORLD_MANIFEST);
  if (!existsSync(manifestPath)) return null;
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); } catch { return null; }
  if (
    manifest?.version !== 1 ||
    manifest.agentProvider !== agentProvider ||
    manifest.agentModel !== agentModel ||
    manifest.insideFence !== insideFence() ||
    !manifest.passwords?.alex ||
    !manifest.passwords?.sam
  ) return null;

  cpSync(join(templateRoot, "shop"), repo, { recursive: true });
  if (seed) {
    seed(repo);
    execFileSync("git", ["-C", repo, "add", "."], { env });
    const status = execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8", env }).trim();
    if (status !== "") execFileSync("git", ["-C", repo, "commit", "-q", "--amend", "--no-edit"], { env });
  }
  const templateConfig = join(templateRoot, "config");
  if (existsSync(templateConfig)) {
    const destConfig = join(root, "config");
    mkdirSync(destConfig, { recursive: true });
    cpSync(templateConfig, destConfig, { recursive: true });
  }
  copyFileSync(join(templateRoot, "state", "orders.db"), db);
  const destToken = join(state, "runner-token");
  copyFileSync(join(templateRoot, "state", "runner-token"), destToken);
  chmodSync(destToken, 0o600);

  const conn = new DatabaseSync(db);
  try {
    conn.exec("BEGIN IMMEDIATE;");
    const runners = conn.prepare("SELECT name, repos FROM runner").all();
    const updateRunner = conn.prepare("UPDATE runner SET repos = ? WHERE name = ?");
    for (const row of runners) {
      const parsed = JSON.parse(String(row.repos));
      const rewritten = parsed.map(p => (p === manifest.repo ? repo : p));
      updateRunner.run(JSON.stringify(rewritten), row.name);
    }
    const verifyRows = conn.prepare("SELECT id, repo, command, timeout_ms, recovery_setup_digest FROM verify_command").all();
    const updateVerify = conn.prepare("UPDATE verify_command SET repo = ?, digest = ? WHERE id = ?");
    for (const row of verifyRows) {
      const oldRepo = String(row.repo);
      const nextRepo = oldRepo === manifest.repo
        ? repo
        : oldRepo === `quick:${manifest.repo}`
          ? `quick:${repo}`
          : oldRepo;
      if (nextRepo !== oldRepo) {
        const digest = verifyCommandDigest(nextRepo, String(row.command), Number(row.timeout_ms), row.recovery_setup_digest ?? null);
        updateVerify.run(nextRepo, digest, row.id);
      }
    }
    conn.exec("COMMIT;");
    // Guard against any future schema addition leaking the template root into a copied world.
    const leakedRunners = conn.prepare("SELECT name FROM runner WHERE repos LIKE ?").all(`%${manifest.root}%`);
    const leakedVerify = conn.prepare("SELECT id FROM verify_command WHERE repo LIKE ?").all(`%${manifest.root}%`);
    if (leakedRunners.length > 0 || leakedVerify.length > 0) {
      throw new Error(`copySeededWorld: stale template root ${manifest.root} remained in ${db}`);
    }
  } catch (error) {
    try { conn.exec("ROLLBACK;"); } catch { /* ignore */ }
    throw error;
  } finally {
    conn.close();
  }
  const passwords = { ...manifest.passwords };
  return { passwords, auth: ["--as", "alex", "--token", passwords.alex] };
}

/** Which build is in a dist folder. A build made while journeys run takes away the page files they are using. */
export function buildStamp(dist) {
  return ["bin.js", "browser"].map(name => { const one = statSync(join(dist, name), { throwIfNoEntry: false }); return one === undefined ? "missing" : `${one.ino}:${one.mtimeMs}`; }).join(" ");
}

export async function world(name, { seed, env = {}, groups = null, flowSpeedup = 1 } = {}) {
  const journeys = option("--journeys", "all");
  if (!JOURNEYS.includes(journeys)) throw new Error(`--journeys is ${JOURNEYS.join(", ")}, not ${journeys}`);
  if (flag("--list")) return listOnly(groups ?? {});
  const BIN = join(here, "dist/bin.js");
  if (!existsSync(BIN)) throw new Error("Build first: npm run build");
  const built = buildStamp(dirname(BIN));
  // What Node loads before a scripted world's Toolroll: the sign-in of its stand-in Claude.
  const signedIn = journeys === "scripted" ? ["--import", new URL("fixtures/claude-sign-in.mjs", import.meta.url).href] : [];
  const { chromium } = await loadPlaywright();
  const only = option("--only", null) === null ? null : new RegExp(option("--only", ""), "i");
  const group = option("--group", null);
  const realChosen = journeys === "real" ? realSelection(only) : null;
  // Marked, and removed at exit however the run ends (--keep keeps it): scripts/suite-lifecycle.mjs.
  const root = realpathSync(makeTempRoot(`so-${name}-e2e-`, { keep: flag("--keep") }));
  const out = resolve(option("--output", join(here, group === "watch" ? "evidence" : "output/e2e", `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`)));
  mkdirSync(out, { recursive: true });
  const repo = join(root, "shop"), state = join(root, "state"), db = join(state, "orders.db");
  mkdirSync(repo); mkdirSync(state);
  const started = Date.now();
  const say = line => { const stamp = `${Math.round((Date.now() - started) / 1000)}s`.padStart(6); console.log(`[${name}] ${stamp}  ${line}`); };
  // The models: a scripted run answers from the journeys' scripts; any other run uses the real CLIs, each call counted.
  // First on the PATH of everything this run starts: the CLI, the console, the worker, a demo, a fresh install.
  const provider = journeys === "scripted" ? scriptedProvider(join(root, "provider")) : countingProvider(join(root, "provider"));
  // Read before isolatedEnvironment replaces process.env.
  const seededWorldDir = option("--seeded-world", process.env.TOOLROLL_E2E_SEEDED_WORLD ?? null);
  // Live verification uses the owner's available coding agent. Scripted worlds keep their existing Claude
  // fixtures; an explicit --real-provider claude retains the Claude integration path when it is available.
  const { agentProvider, agentModel } = await resolveWorldAgent({
    journeys,
    realProvider: option("--real-provider", "codex"),
    realModel: option("--real-model", null),
  });
  const leadProvider = `${agentProvider}-subscription`;
  // A scripted run is a throwaway computer (isolated-env.mjs): this process's environment is replaced by one built from
  // nothing, so everything it starts — the CLI, the console, the worker, a demo, a fresh install, and the agents those
  // start — has this world's HOME, XDG folders and an allowlisted PATH (its stand-ins, approved tools), finds no agent
  // CLI but the scripted stand-ins, no gh but a scripted one, and hands any page to a recording opener. Every child's
  // environment is checked again right before it starts (checkedEnv). A residue check reads the person's home before
  // and after (ISOLATION_CHECK). A real-model run keeps the person's home: the real CLIs sign in from it.
  let isolation = null, residue = null;
  ownRoot(root);
  if (provider.mode === "scripted") {
    isolation = isolatedEnvironment({ root, flowSpeedup, first: [provider.bin], tools: group === null || group === "mail" ? ["docker"] : [], set: {
      XDG_CONFIG_HOME: join(root, "config"),
      // The run's own temp folder (a suite's root: short, so the console's socket paths fit), else this world's.
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR, TMP: process.env.TMPDIR, TEMP: process.env.TMPDIR } : {}),
    } });
    assertIsolated(isolation.env, { root, homes: PERSON_HOMES });
    residue = residueCheck({ root, repos: [repo], homes: PERSON_HOMES, acceptUnreadable: process.env.TOOLROLL_RESIDUE_UNREADABLE === "accept" });
    for (const name of Object.keys(process.env)) delete process.env[name];
    Object.assign(process.env, isolation.env);
  } else {
    // A real-model world never runs a faster flow clock, whatever the caller's environment held.
    delete process.env.TOOLROLL_FLOW_CLOCK_SPEEDUP; delete process.env.TOOLROLL_FLOW_CLOCK_WORLD;
    realModelHome = process.env.HOME;
    process.env.PATH = `${provider.bin}${delimiter}${process.env.PATH ?? ""}`;
    // gh keeps its own sign-in in a real-model run (the person's own computer, on purpose).
    process.env.GH_CONFIG_DIR ??= join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh");
    // Everything this run starts reads the world's own config folder, never the person's (their saved central profile
    // would send the CLI elsewhere, and inside a check's fence it can't even be looked at).
    process.env.XDG_CONFIG_HOME = join(root, "config");
  }

  const cli = (argv, { ok = [0], json = true, env = {} } = {}) => {
    try {
      const stdout = execFileSync(process.execPath, refusePort4180([...signedIn, BIN, ...argv, "--db", db, ...(json ? ["--json"] : [])]), { encoding: "utf8", env: checkedEnv(process.env, { NODE_OPTIONS: "", ...env }), stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
      return json ? JSON.parse(stdout) : stdout;
    } catch (error) {
      if (ok.includes(error.status)) return json ? JSON.parse(error.stdout) : error.stdout;
      throw new Error(`standing-orders ${argv.join(" ")}: ${(error.stdout ?? "") + (error.stderr ?? "")}`.slice(0, 2000));
    }
  };
  const sql = query => execFileSync("sqlite3", ["-json", "-cmd", ".timeout 15000", db, query], { encoding: "utf8", env: checkedEnv() }).trim() || "[]";
  const rows = query => JSON.parse(sql(query));

  const results = [];
  const failed = new Set();
  const openPages = [];
  const catalogue = [];
  let current = null;
  /** The model calls made while `body` ran: model turns, and how many of them were real. */
  const calls = async body => {
    const before = provider.journal().length;
    try { return await body(); } finally { calls.last = turnsOf(provider.journal().slice(before)); }
  };
  // Every result names what it needs, so a runner can retry just the failed journeys and what they need (e2e-parallel.mjs).
  // A journey says its mode and groups (scripts with groups): it runs when this run takes its group and its mode.
  async function check(title, needs, body, { always = false, mode = null, groups: in_ = null } = {}) {
    const at = Date.now();
    if (!always) catalogue.push({ name: title, needs, mode, groups: in_ ?? [] });
    if (!always && in_ !== null && group !== null && !in_.includes(group)) return null;
    if (!always && !MODES.includes(mode)) throw new Error(`"${title}" doesn't say whether it is ${MODES.join(" or ")}`);
    const chosen = always || (journeys === "all" ? only === null || only.test(title) : journeys === "scripted" ? mode === SCRIPTED && (only === null || only.test(title)) : realChosen.has(title));
    const tag = always ? {} : { mode };
    if (!chosen) { results.push({ name: title, needs, ...tag, state: "not selected" }); return null; }
    const missing = needs.filter(one => failed.has(one));
    if (missing.length > 0) { results.push({ name: title, needs, ...tag, state: "skipped", because: missing }); say(`SKIP  ${title} (needs ${missing.join(", ")})`); failed.add(title); return null; }
    say(`...   ${title}${always ? "" : ` [${mode}]`}`);
    current = title;
    try {
      const detail = await calls(body);
      results.push({ name: title, needs, ...tag, state: "passed", seconds: Math.round((Date.now() - at) / 100) / 10, modelCalls: calls.last, ...(detail === undefined ? {} : { detail }) });
      say(`PASS  ${title} (${Math.round((Date.now() - at) / 1000)} s)`);
      return detail ?? true;
    } catch (error) {
      failed.add(title);
      if (error instanceof Skip) { results.push({ name: title, needs, ...tag, state: "skipped", because: [error.message] }); say(`SKIP  ${title} (${error.message})`); return null; }
      const file = join(out, `${results.length + 1}-failed.png`);
      for (const one of openPages) await one.screenshot({ timeout: 5000, path: file.replace(".png", `-${openPages.indexOf(one)}.png`) }).catch(() => undefined);
      results.push({ name: title, needs, ...tag, state: "failed", seconds: Math.round((Date.now() - at) / 100) / 10, modelCalls: calls.last, error: error instanceof Error ? error.message : String(error) });
      say(`FAIL  ${title}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
      if (process.env.TOOLROLL_RELEASE_FAIL_FAST === "1") {
        writeFileSync(join(out, "report.json"), JSON.stringify({ results }));
        throw error;
      }
      return null;
    } finally {
      current = null;
    }
  }
  /** Script the model's answers for the journey that's running (a scripted run only; a real run asks real models). */
  const script = (...rules) => provider.add(current ?? "world", ...rules);

  say(`workspace ${root}`);
  const git = (...rest) => execFileSync("git", ["-C", repo, ...rest], { encoding: "utf8", env: checkedEnv() }).trim();
  let passwords, auth;
  const copied = seededWorldDir ? copySeededWorld(seededWorldDir, { root, repo, state, db, seed, agentProvider, agentModel, env: checkedEnv() }) : null;
  if (copied !== null) {
    ({ passwords, auth } = copied);
    say(`seeded from template ${seededWorldDir}`);
  } else {
    initBaseRepo(repo, { seed, env: checkedEnv() });
    if (insideFence()) say("inside the check's macOS sandbox: this world's agents run without a sandbox of their own (the check's still holds)");
    ({ passwords, auth } = await seedWorldState({ bin: BIN, repo, state, db, agentProvider, agentModel, env: checkedEnv() }));
  }

  // --console-port: this world's console port (a range of the caller's own), else any free one. (--port is a script's
  // own: first-result-e2e.mjs gives it to the newcomer's Toolroll.)
  const port = Number(option("--console-port", "0")) || await freePort();
  if (port === 4180) throw new Error("--console-port: never 4180, the person's own console");
  const base = `http://127.0.0.1:${port}`;
  const logs = { serve: createWriteStream(join(out, "serve.log")), watch: createWriteStream(join(out, "watch.log")) };
  processesIn(out);
  const running = new Map();
  const start = (label, argv) => {
    const child = spawnOwned(label, process.execPath, [...signedIn, BIN, ...argv, "--db", db], { env: { ...process.env, NODE_OPTIONS: "", TOOLROLL_MATE_TRACE: "1", STANDING_ORDERS_MATE_TRACE: "1", TOOLROLL_NO_PLAN_PROBE: "1", STANDING_ORDERS_NO_PLAN_PROBE: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(logs[label], { end: false }); child.stderr.pipe(logs[label], { end: false });
    running.set(label, { child, argv });
    return child;
  };
  /** Kill the console and the worker where they stand, as a crash or a power cut would (nothing gets to finish or tidy
   * up), then start both again on the same port and database. The worker's project is free once the dead one's lease
   * ends (within a minute): a service manager keeps starting it until then, so this starts it then. */
  const crash = async () => {
    const stopped = ["serve", "watch"].map(label => { const { child, argv } = running.get(label); return { label, argv, gone: once(child, "exit"), group: child.pid }; });
    for (const one of stopped) process.kill(-one.group, "SIGKILL");
    await Promise.all(stopped.map(one => one.gone));
    const [serve, watch] = stopped;
    start(serve.label, serve.argv);
    await until("the console to answer again", async () => (await fetch(`${base}/login`).catch(() => null))?.ok, { timeoutMs: 30_000, everyMs: 250 });
    await until("the killed worker's lease to end", async () => rows("SELECT expires_at FROM watch_lease").every(one => Date.parse(one.expires_at) <= Date.now()), { timeoutMs: 75_000, everyMs: 500 });
    start(watch.label, watch.argv);
  };
  start("serve", ["serve", "--repo", repo, "--port", String(port)]);
  start("watch", ["watch", "--runner", "worker", "--token-file", join(state, "runner-token"), "--repo", repo, "--pool", join(root, "worktrees"),
    // The worker wakes on every change; its tick is the pace of timers (a flow's wait, a subagent's next turn). A scripted
    // model answers at once, so a scripted run ticks every half second rather than wait out a two-second beat each time.
    "--for", String(120 * 60_000), "--tick-every", journeys === "scripted" ? "500" : "2000", "--reconcile-every", "5000", "--bridge-every", "3600000"]);
  await until("the console to answer", async () => (await fetch(`${base}/login`)).ok, { timeoutMs: 30_000, everyMs: 500 });
  say(`console ${base}, worker running`);
  // The speed each process actually applies (src/flow-clock.ts writes it beside the world's marker): never assume the
  // harness's ask took effect; a journey that expects seconds must not run at real speed.
  const speedNow = flowSpeedup > 1 && provider.mode === "scripted" ? await (async () => {
    // A file still being written is empty: that isn't a speed yet.
    const seen = label => { try { return Number(readFileSync(join(root, `.toolroll-flow-clock-${label}`), "utf8")) || null; } catch { return null; } };
    await until("the console and worker to report their flow clock", async () => seen("serve") !== null && seen("watch") !== null, { timeoutMs: 30_000, everyMs: 250 });
    const speeds = [seen("serve"), seen("watch")];
    if (speeds.some(one => one !== flowSpeedup)) throw new Error(`the harness asked for a flow clock x${flowSpeedup}, but the console runs x${speeds[0]} and the worker x${speeds[1]}`);
    return flowSpeedup;
  })() : 1;

  const browser = await chromium.launch(chromiumLaunchOptions({}, { ephemeral: true }));
  const problems = [];
  /** A person at a browser, signed in; everything that goes wrong in their pages is kept. */
  async function signIn(who, viewport = { width: 1440, height: 900 }, colorScheme = "light") {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, colorScheme });
    const page = await context.newPage();
    const where = () => { try { return new URL(page.url()).pathname; } catch { return "(unknown path)"; } };
    page.on("pageerror", error => { if (!SKIPPED_FADE.test(String(error))) problems.push(`${who} on ${where()}: ${String(error)}`); });
    page.on("console", message => { if (message.type() === "error" && !/Failed to load resource/.test(message.text()) && !SKIPPED_FADE.test(message.text())) problems.push(`${who} on ${where()}: ${message.text()}`); });
    let step = "opening /login";
    try {
      await page.goto(`${base}/login`);
      step = "filling the sign-in form";
      await page.fill('input[name="name"]', who);
      await page.fill('input[name="token"]', passwords[who]);
      step = "submitting the sign-in form";
      const [response] = await Promise.all([page.waitForNavigation(), page.press('input[name="token"]', "Enter")]);
      // A protected loopback install answers with the key's one delivery page, which stores it and moves on by itself.
      const first = response ? `${response.request().method()} HTTP ${response.status()}` : "a same-document navigation";
      step = `waiting for a page outside /login after ${first}`;
      await page.waitForURL(url => !url.pathname.startsWith("/login"), { timeout: 30_000 });
    } catch (error) {
      // Read only visible page labels: the delivery script contains the key. A page whose next load never answers can't be
      // read at all, so this look is bounded and never hides the failure itself.
      const label = page.waitForFunction(() => {
        const refusal = document.querySelector('form[action="/login"]') && document.querySelector(".k-refusal [role=alert]");
        return {
          path: location.pathname, title: document.title,
          formError: refusal?.checkVisibility({ visibilityProperty: true }) ? refusal.innerText.trim() : null,
          deliveryPage: document.querySelector("body > p")?.innerText.startsWith("Opening Toolroll") === true,
        };
      }, null, { timeout: 5_000 });
      const shown = await label.then(one => one.jsonValue()).catch(() => ({ path: where(), page: "unavailable" }));
      const secret = passwords[who], clean = text => (secret ? text.replaceAll(secret, "[redacted]") : text).replace(/[a-f0-9]{64}/gi, "[redacted]");
      throw new Error(clean(`Sign-in for ${who} failed while ${step} (${error.name}: ${String(error.message).split("\n")[0]}): ${JSON.stringify(shown)}`));
    }
    openPages.push(page);
    return page;
  }
  const page = await signIn("alex");
  const json = async path => { const response = await page.request.get(`${base}${path}`, { headers: { accept: "application/json" } }); if (!response.ok()) throw new Error(`${path} answered ${response.status()}`); return response.json(); };
  /** A screenshot once the page has settled: any page change and other finite animations finished (never mid-fade). The
   * no-script fallback's delayed reveal (so-fallback-in, workspace.css) isn't one: once the workspace renders it only
   * holds back the toasts' empty region for 1.2 s. */
  const settle = on => on.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter(one => one.effect?.getComputedTiming().iterations !== Infinity && one.animationName !== "so-fallback-in").map(one => one.finished.catch(() => undefined))),
    new Promise(done => setTimeout(done, 2000)),
  ])).catch(() => undefined);
  const shot = async name => { await settle(page); return page.screenshot({ path: join(out, `${name}.png`) }); };

  /** The lead's tool calls the console has traced (TOOLROLL_MATE_TRACE) since `from` bytes into its log: what each asked and got back. */
  const leadCalls = (from = 0) => {
    const log = join(out, "serve.log");
    if (!existsSync(log)) return [];
    return readFileSync(log).subarray(from).toString("utf8").split("\n").filter(line => line.startsWith("mate-trace ")).flatMap(line => { try { return [JSON.parse(line.slice("mate-trace ".length))]; } catch { return []; } });
  };
  const logSize = () => { try { return statSync(join(out, "serve.log")).size; } catch { return 0; } };

  /**
   * Send the lead a message and wait for its reply (a real Claude turn); returns the reply element, its text, and the
   * tools the lead called for it with what each returned. `project` asks in that project's chat.
   */
  async function askLead(message, on = page, { project = null } = {}) {
    const where = project === null ? "/chat" : `/chat?project=${encodeURIComponent(project)}`;
    if (!on.url().endsWith(where)) await on.goto(`${base}${where}`);
    await on.waitForSelector("[data-workspace-composer] textarea");
    const before = await on.locator("[data-workspace-chat] [data-message-id]").count();
    const from = logSize();
    await on.fill("[data-workspace-composer] textarea", message);
    await on.click('[data-workspace-composer] button[type="submit"]');
    await until(`the lead's reply to “${message.slice(0, 60)}”`, async () => (await on.locator("[data-workspace-chat] [data-message-id]").count()) >= before + 2,
      { timeoutMs: REAL_TURN_MS, everyMs: 2000, seen: async () => `${(await on.locator("[data-workspace-chat] [data-message-id]").count()) - before} new messages; ${JSON.stringify(leadCalls(from).map(one => one.tool))} called` });
    await sleep(1000);
    const reply = on.locator("[data-workspace-chat] [data-message-id]").last();
    return { reply, text: (await reply.innerText()).replace(/\s+/g, " "), calls: leadCalls(from) };
  }
  /** Wait for a pending card in the lead's reply; a reply without one fails naming the wait and quoting the reply. */
  async function pendingCard(reply, what, { label = null, timeoutMs = 30_000 } = {}) {
    let card = reply.locator('[data-view="chat-card"][data-card-state="pending"]');
    if (label !== null) card = card.filter({ hasText: label });
    await waitFor(card.first(), what, { timeoutMs, seen: async () => `the reply “${(await reply.innerText()).replace(/\s+/g, " ").slice(0, 300)}”` });
    return card.first();
  }
  async function confirmCard(reply, label) {
    const card = await pendingCard(reply, `the “${label}” card in the lead's reply`, { label, timeoutMs: 10_000 });
    await card.locator("[data-card-confirm]").click();
    await until(`the “${label}” card to be confirmed`, async () => (await reply.locator('[data-view="chat-card"][data-card-state="confirmed"]').filter({ hasText: label }).count()) > 0, { timeoutMs: 30_000 });
    return reply.locator('[data-view="chat-card"][data-card-state="confirmed"]').filter({ hasText: label }).first();
  }

  async function finish(title) {
    // Whatever --only picked, the pages it opened are checked.
    await check(BROWSER_CHECK, [], async () => { if (problems.length > 0) throw new Error(problems.slice(0, 5).join(" | ")); }, { always: true });
    await browser.close();
    // The console, the worker and anything a journey started and still owns: every group gone before the report.
    const unstopped = await stopOwned().then(() => null, error => error.message);
    // A scripted run proves no model call went unanswered, the ones made in the background included.
    if (provider.mode === "scripted") await check(PROVIDER_CHECK, [], async () => {
      const wrong = provider.journal().filter(one => one.turn && !one.ok && !one.intended);
      if (wrong.length > 0) throw new Error(wrong.slice(0, 3).map(one => `${one.provider} ${one.role}: ${one.error}`).join(" | "));
    }, { always: true });
    if (provider.mode === "real") await check("Live coding-agent turns use the selected provider", [], async () => {
      const wrong = provider.journal().filter(one => one.turn && one.role !== "subagent" && one.provider !== agentProvider);
      if (wrong.length > 0) throw new Error(`Selected ${agentProvider}, but model turns used ${[...new Set(wrong.map(one => one.provider))].join(", ")}`);
    }, { always: true });
    if (provider.mode === "real") await check("Subagent model calls have counted provider attempts", [], async () => {
      const calls = provider.journal().filter(one => one.turn && one.role === "subagent");
      if (calls.length === 0) return;
      const attempts = rows("SELECT provider, model, backup_of, pending FROM subagent_turn");
      for (const name of ["claude", "codex"]) if (calls.filter(one => one.provider === name).length > attempts.filter(one => one.provider === name).length) throw new Error(`${name} subagent calls lack attempt records`);
      if (attempts.some(one => one.pending === 1)) throw new Error("A subagent attempt did not settle");
      if (attempts.some(one => one.provider === "codex" && one.backup_of === null)) throw new Error("A Codex subagent attempt lacks its primary refusal");
    }, { always: true });
    // A LIMITED residue check (isolated-env.mjs residueCheck): Claude transcript folders named after this world, its
    // repository's build cache and Toolroll's git incident log in the person's home, read-only, before and after; a
    // place that can't be read is unknown and fails the check (unless this run's own sandbox denies it). Plus: no real
    // model turn in the provider journal, and this process's environment is still the world's.
    if (isolation !== null) await check(ISOLATION_CHECK, [], async () => {
      const wrong = [];
      const { left, unknown, unknownFails, acceptedUnreadable } = residue.check();
      if (acceptedUnreadable) say(acceptedLine(unknown, PERSON_HOMES));
      if (left.length > 0) wrong.push(`residue in the person's home (${left.length}): ${left.slice(0, 5).join(", ")}`);
      if (unknownFails) wrong.push(`the residue check couldn't read ${unknown.join(", ")}: unknown, not clean (TOOLROLL_RESIDUE_UNREADABLE=accept says a run accepts that)`);
      const real = turnsOf(provider.journal()).real;
      if (real > 0) wrong.push(`${real} real model turn${real === 1 ? "" : "s"} in a scripted run`);
      try { assertIsolated(process.env, { root, homes: PERSON_HOMES }); } catch (error) { wrong.push(error.message); }
      if (wrong.length > 0) throw new Error(wrong.join(" | "));
      const opened = openedLines(isolation.opened);
      return { checked: "transcripts named after this run, its build cache, git incidents", ...(acceptedUnreadable ? { accepted: acceptedLine(unknown, PERSON_HOMES) } : {}), ...(opened.length === 0 ? {} : { browserOpenerHanded: opened.length }) };
    }, { always: true });
    const rebuilt = buildStamp(dirname(BIN)) === built ? null : "Toolroll was built again while these journeys ran, so a page may have lost its files. Run them again once the build is done.";
    const journal = provider.journal();
    writeFileSync(join(out, "model-calls.jsonl"), journal.map(one => JSON.stringify(one)).join("\n") + (journal.length > 0 ? "\n" : ""));
    results.splice(0, results.length, ...results.filter(one => one.state !== "not selected"));
    const passed = results.filter(one => one.state === "passed").length, bad = results.filter(one => one.state === "failed").length, skipped = results.filter(one => one.state === "skipped").length;
    const modelCalls = turnsOf(journal);
    const catalogued = groups === null ? [] : catalogueProblems(catalogue, groups);
    const report = { startedAt: new Date(started).toISOString(), minutes: Math.round((Date.now() - started) / 6000) / 10, workspace: root, journeys, models: provider.mode, agentProvider, agentModel, leadProvider, modelCalls, passed, failed: bad, skipped, results, ...(unstopped === null ? {} : { unstopped }), ...(catalogued.length === 0 ? {} : { catalogue: catalogued }) };
    writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n");
    // The release check reads results only from its pipes (check-results.mjs), never from report.json: one line per
    // journey, then the group's own end.
    for (const one of results) checkResult({ kind: "journey", name: one.name, state: one.state === "passed" || one.state === "failed" ? one.state : "skipped" });
    checkResult({ kind: "journey-end", browserCheck: results.find(one => one.name === BROWSER_CHECK)?.state ?? null, unstopped: unstopped !== null, catalogue: catalogued.length });
    writeFileSync(join(out, "report.md"), [`# ${title} — ${passed} passed, ${bad} failed, ${skipped} skipped (${report.minutes} min)`, "",
      `Models: ${provider.mode === "scripted" ? `scripted (${modelCalls.scripted} scripted model calls)` : "real"}; coding agent: ${agentProvider} (${agentModel}); real CLI turns: ${modelCalls.real}`, "",
      ...results.map(one => `- ${one.state === "passed" ? "✅" : one.state === "failed" ? "❌" : "⏭️"} ${one.name}${one.mode === undefined ? "" : ` [${one.mode}]`}${one.seconds === undefined ? "" : ` — ${one.seconds} s`}${one.error ? `\n  - ${one.error.split("\n")[0]}` : ""}${one.state === "skipped" ? `\n  - skipped: ${one.because.join(", ")}` : ""}`),
      ...(rebuilt === null ? [] : [`- ${rebuilt}`]),
      ...(unstopped === null ? [] : [`- Cleanup failed. ${unstopped}. See ${PROCESSES_FILE}`]),
      ...catalogued.map(one => `- ❌ ${one}`),
      "", `Workspace: ${root}${flag("--keep") ? "" : " (removed; --keep keeps it)"}`, `Logs and screenshots: ${out}`, ""].join("\n"));
    say(`${passed} passed, ${bad} failed, ${skipped} skipped; model calls: ${modelCalls.scripted} scripted, ${modelCalls.real} real — ${join(out, "report.md")}`);
    if (rebuilt !== null) say(rebuilt);
    for (const one of catalogued) say(`journeys: ${one}`);
    if (unstopped !== null) say(`left running: ${unstopped}`);
    // The world goes whatever the outcome (the report, logs and screenshots stay in the output folder); --keep keeps it.
    if (!flag("--keep")) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    process.exitCode = bad === 0 && unstopped === null && catalogued.length === 0 ? 0 : 1;
  }

  return { root, repo, state, db, out, base, port, passwords, auth, cli, sql, rows, until, check, say, git, crash, browser, signIn, page, json, shot, askLead, leadCalls, pendingCard, confirmCard, problems, openPages, start, finish, bin: BIN, signedIn,
    journeys, scripted: provider.mode === "scripted", flowSpeedup: speedNow, provider, agentProvider, agentModel, leadProvider, script, listing: false };
}

/** The journeys to run again from a failed group's report: the failed ones, the ones skipped because of them, and everything
 * those need. Null when the whole group has to run again. */
export function retrySet(results) {
  // A console error can come from any journey, passed ones included: that failure retries the whole group.
  if (results.some(one => one.name === BROWSER_CHECK && one.state === "failed")) return null;
  const failed = results.filter(one => one.state === "failed").map(one => one.name);
  if (failed.length === 0 || results.some(one => !Array.isArray(one.needs))) return null;
  const again = new Set(failed);
  for (let grew = true; grew;) {
    grew = false;
    for (const one of results) {
      const wanted = again.has(one.name) ? one.needs : one.state === "skipped" && one.needs.some(need => again.has(need)) ? [one.name] : [];
      for (const each of wanted) if (!again.has(each)) { again.add(each); grew = true; }
    }
  }
  return results.map(one => one.name).filter(one => again.has(one));
}
export const exactly = names => `^(?:${names.map(one => one.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`;
/** A retry that cleared a failed run, from both reports: every journey that failed the first time, and the browser-error
 * check, PASSED the second time. A journey skipped (or not run) the second time proved nothing. */
export function retryCleared(before, after) {
  if (!after) return false;
  const state = new Map(after.map(each => [each.name, each.state]));
  const mustPass = new Set(before.filter(each => each.state === "failed").map(each => each.name));
  if (after.some(each => each.name === BROWSER_CHECK)) mustPass.add(BROWSER_CHECK);
  return [...mustPass].every(name => state.get(name) === "passed");
}

/** A mail server that keeps what it's sent (SMTP, no TLS, no sign-in): the oracle for emails. */
export function mailSink() {
  const received = [];
  const server = createServer(socket => {
    let buffer = "", reading = false, current = { to: [], data: "" };
    socket.write("220 e2e ESMTP\r\n");
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (reading) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          current.data = buffer.slice(0, end); buffer = buffer.slice(end + 5); reading = false;
          received.push(current); current = { to: [], data: "" }; socket.write("250 queued\r\n"); continue;
        }
        const newline = buffer.indexOf("\r\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 2);
        if (/^EHLO/i.test(line)) socket.write("250-e2e\r\n250 SIZE 10000000\r\n");
        else if (/^RCPT TO:/i.test(line)) { current.to.push(line.slice(8)); socket.write("250 ok\r\n"); }
        else if (/^DATA/i.test(line)) { reading = true; socket.write("354 go\r\n"); }
        else if (/^QUIT/i.test(line)) { socket.write("221 bye\r\n"); socket.end(); }
        else socket.write("250 ok\r\n");
      }
    });
  });
  return new Promise(done => server.listen(0, "127.0.0.1", () => done({ server, port: server.address().port, received })));
}

/**
 * Eight k1: Toolroll hands a one-time sign-in link to the browser only through a 0600 page, started with the platform's
 * own opener (`open` on macOS, `xdg-open` on Linux) and the page's path as its one argument — never through
 * TOOLROLL_BROWSER_COMMAND. A journey puts this recording stand-in first on the started Toolroll's PATH under that name:
 * it records every argument it was given (`<record>.argv`, one per line) and copies the page it was handed to `record`
 * (same user; the page itself goes once the link is used), as a browser reads it. Returns the stand-in's name.
 */
export function signInOpenerStandIn(bin, record) {
  const name = process.platform === "darwin" ? "open" : "xdg-open";
  const word = text => `'${String(text).replace(/'/g, "'\\''")}'`;
  writeFileSync(join(bin, name), `#!/bin/sh\numask 077\nfor arg in "$@"; do printf '%s\\n' "$arg" >> ${word(`${record}.argv`)}; done\n`
    + `cp "$1" ${word(`${record}.part`)} && mv ${word(`${record}.part`)} ${word(record)}\n`, { mode: 0o755 });
  return name;
}

/**
 * The address the last page handed to the stand-in moves the browser on to (its location.replace, as a browser follows
 * it), or null before one was handed over. Throws if the stand-in was ever given anything but a sign-in page's path:
 * a `/login/once/` address or a code in its arguments is exactly what must never happen (GiveUp: a wait stops at once).
 */
export function signInLinkFrom(record) {
  if (!existsSync(record)) return null;
  const argv = existsSync(`${record}.argv`) ? readFileSync(`${record}.argv`, "utf8").split("\n").filter(line => line !== "") : [];
  for (const arg of argv) {
    if (arg.includes("/login/once/") || /[A-Za-z0-9_-]{43}/.test(arg) || !/\/sign-in-[A-Za-z0-9]{6}\/open\.html$/.test(arg)) throw new GiveUp(`the browser opener was handed ${arg.includes("/login/once/") ? "a sign-in link" : "something other than a sign-in page"} in its arguments`);
  }
  const page = readFileSync(record, "utf8");
  const target = /location\.replace\(("(?:[^"\\]|\\.)*")\)/.exec(page);
  return target === null ? null : JSON.parse(target[1]);
}
