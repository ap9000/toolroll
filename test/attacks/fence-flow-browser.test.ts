/**
 * Attack: a flow's script starting Chromium (flow-browser.ts). On 2026-11-01 every real-model journey crashed: the
 * journeys run as a flow's "Run a script" zone, and only a project check's fence carried Chromium's one service
 * (sandbox-runtime.ts SEATBELT_CHROMIUM), so Playwright's headless shell aborted at start (SIGTRAP).
 *
 * Now a script zone that says `browser: true` runs only while a person's approval of browser use stands for the flow as
 * it is (its digest, the zone's script), proved when the card is picked up and again at launch. Without it the card waits
 * with a plain line naming the missing approval and nothing runs. A lead's or remote run's token never approves it. The
 * small guard (toolroll-guard.ts) no longer stops Chromium itself, so the native row proves only that an approved zone
 * really starts it: Playwright's cached headless shell, skipped, with its reason, where it isn't installed.
 */
import { onLaunchPlatform } from "../launch-platform.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { run as exec } from "../../src/exec.js";
import { browserApprovalDigest, browserStanding, browserTermsOf, revokeFlowBrowser, signFlowBrowser } from "../../src/flow-browser.js";
import { saveScript } from "../../src/flow-scripts.js";
import { runFlowSteps, type StepIo } from "../../src/flow-steps.js";
import { flowFromSteps, flowTerms, validateFlowDefinition } from "../../src/flows.js";
import { addApprover } from "../../src/scope.js";
import { openStore, type Store } from "../../src/store.js";
import { needs, repository, seatbelt, useScratch, write } from "./harness.js";

const T0 = new Date("2026-11-01T12:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const scratch = useScratch("flow-browser");
let root: string, state: string, repo: string, pool: string, store: Store;
beforeEach(() => {
  root = scratch();
  state = join(root, "toolroll");
  pool = join(state, "worktrees");
  mkdirSync(pool, { recursive: true });
  repo = repository(join(root, "shop"), { "README.md": "Shop\n" });
  store = openStore(join(state, "orders.db"));
  for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", T0);
  if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
  return () => store.close();
});

const stepIo = (): StepIo => ({ gh: vi.fn(), git: exec, shell: exec, fetch: vi.fn() as unknown as typeof fetch, dir: state, scratch: join(pool, "flow-checks"), base: "main", home: join(root, "home") });
const save = (name: string, body: string) => { const saved = saveScript(store, repo, { name, about: "Probes", body, timeoutMinutes: 2 }, "alex", T0); if (!saved.ok) throw new Error(saved.message); };
/** A flow with one script zone per entry: `browser` says it starts one. */
const flowOf = (zones: { id: string; script: string; browser?: boolean; runIn?: "folder" | "copy" }[]) => store.createFlow({ repo, name: "Journeys",
  definitionJson: JSON.stringify(flowFromSteps([{ title: "Inbox", kind: "inbox" }, ...zones.map(one => ({ id: one.id, title: `Run ${one.id}`, kind: "check" as const, script: one.script, runIn: one.runIn ?? "folder", ...(one.browser === undefined ? {} : { browser: one.browser }) }))], null)), by: "alex" }, T0);
/** The approval digest of the flow as it stands now (what a preview would show). */
const digestNow = (flow: number) => { const terms = browserTermsOf(store, store.getFlow(flow)!); return terms === null ? "none" : browserApprovalDigest(terms); };
const card = (flow: number, stage: string) => store.addFlowCard({ flow, title: "Nightly", description: null, stage, by: "alex", byKind: "person" }, T0);
const outcome = (id: number) => { const one = store.getFlowCard(id)!; return { stage: one.stage, output: one.outputs[Object.keys(one.outputs)[0] ?? ""] ?? "", waiting: one.waiting, note: one.note }; };

describe("attack: Chromium from a flow's script zone", () => {
  test("the drawing says it and its words say it; a zone saved before keeps its digest", () => {
    const done = { id: "done", title: "Done", kind: "done" as const };
    const plain = flowFromSteps([{ title: "Run", kind: "check", script: "journeys" }, done], null);
    const marked = flowFromSteps([{ title: "Run", kind: "check", script: "journeys", browser: true }, done], null);
    expect(plain.stages[0]).not.toHaveProperty("browser");
    expect(marked.stages[0]!.browser).toBe(true);
    expect(flowFromSteps([{ id: marked.stages[0]!.id, title: "Run", kind: "check", script: "journeys", browser: false }, done], marked).stages[0]).not.toHaveProperty("browser");
    expect(validateFlowDefinition(JSON.parse(JSON.stringify({ ...plain, stages: [{ ...plain.stages[0], browser: false }, plain.stages[1]] }))).stages[0]).not.toHaveProperty("browser");
    expect(() => validateFlowDefinition(JSON.parse(JSON.stringify({ ...plain, stages: [{ ...plain.stages[0], browser: "yes" }, plain.stages[1]] })))).toThrow();
    expect(flowTerms(marked, null).join("\n")).toMatch(/Starts a browser .* a person approves browser use/);
    expect(flowTerms(plain, null).join("\n")).not.toMatch(/browser/);
  });

  test("standing: only a person's approval of this very drawing and script; edits, a new script version and revoking end it", () => {
    save("journeys", "echo ran");
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }, { id: "other", script: "journeys" }]);
    expect(browserStanding(store, flow, "run")).toMatchObject({ allowed: false, said: expect.stringContaining(`toolroll flows browser ${flow} on`) });
    // A machine credential standing in for a person never approves it, nor a missing or unknown proof.
    for (const proof of ["lead-token", "remote-token", null, "bogus"]) {
      expect(signFlowBrowser(store, { flow, signer: "alex", proof, sawDigest: digestNow(flow) }, T0), String(proof)).toMatchObject({ ok: false });
    }
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
    // The digest the person read must still be the flow's.
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: "0".repeat(32) }, T0)).toMatchObject({ ok: false });
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0)).toMatchObject({ ok: true, grant: { zones: [{ zone: "run", script: "journeys", version: 1 }] } });
    expect(browserStanding(store, flow, "run")).toEqual({ allowed: true });
    // A zone that doesn't say it starts a browser never gets it, approved flow or not.
    expect(browserStanding(store, flow, "other").allowed).toBe(false);
    // A new version of the zone's script ends it.
    save("journeys", "echo changed");
    expect(browserStanding(store, flow, "run")).toMatchObject({ allowed: false, said: expect.stringContaining("earlier version") });
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "session", sawDigest: digestNow(flow) }, at(1)).ok).toBe(true);
    expect(browserStanding(store, flow, "run").allowed).toBe(true);
    // Changing the drawing ends it (here: marking a second zone).
    const row = store.getFlow(flow)!;
    const next = flowFromSteps([{ title: "Inbox", kind: "inbox" }, { id: "run", title: "Run run", kind: "check", script: "journeys", runIn: "folder", browser: true }, { id: "other", title: "Run other", kind: "check", script: "journeys", runIn: "folder", browser: true }], JSON.parse(row.definitionJson));
    expect(store.saveFlow(flow, { name: row.name, definitionJson: JSON.stringify(next), sawRevision: row.revision, by: "alex" }, at(2))).toBe(true);
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
    expect(browserStanding(store, flow, "other").allowed).toBe(false);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, at(3)).ok).toBe(true);
    expect(browserStanding(store, flow, "other").allowed).toBe(true);
    expect(revokeFlowBrowser(store, flow, "alex", at(4))).toBe(true);
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
    expect(revokeFlowBrowser(store, flow, "alex", at(5))).toBe(false);
  });

  test("a grant row tampered to another flow's digest or a machine proof doesn't stand", () => {
    save("journeys", "echo ran");
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }]);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0).ok).toBe(true);
    store.handle.prepare("UPDATE flow_browser_grant SET proof = 'lead-token' WHERE flow = ?").run(flow);
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
    store.handle.prepare("UPDATE flow_browser_grant SET proof = 'password-now', digest = ? WHERE flow = ?").run("f".repeat(32), flow);
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
    store.handle.prepare("UPDATE flow_browser_grant SET zones_json = 'not json' WHERE flow = ?").run(flow);
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
  });

  test("bound to what runs: the drawing and script object the launch holds, every covered script, versions not just contents, and a live approver", () => {
    save("journeys", "echo ran");
    save("helper", "echo helper");
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }, { id: "second", script: "helper", browser: true }]);
    const drawing = () => validateFlowDefinition(JSON.parse(store.getFlow(flow)!.definitionJson), { stored: true });
    const approvedRun = { definition: drawing(), script: store.flowScript(repo, "journeys")! };
    // The digest read before a script was swapped doesn't approve the swap.
    const before = browserApprovalDigest(browserTermsOf(store, store.getFlow(flow)!)!);
    save("journeys", "echo swapped");
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: before }, T0)).toMatchObject({ ok: false });
    save("journeys", "echo ran");
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0).ok).toBe(true);
    const current = { definition: drawing(), script: store.flowScript(repo, "journeys")! };
    expect(browserStanding(store, flow, "run", current)).toEqual({ allowed: true });
    // A script object read before the approval (same text, an older version) is not what was approved.
    expect(browserStanding(store, flow, "run", approvedRun).allowed).toBe(false);
    // The launch holds a script the approval didn't cover (another script's object): no.
    expect(browserStanding(store, flow, "run", { definition: current.definition, script: store.flowScript(repo, "helper")! }).allowed).toBe(false);
    // A drawing the launch read that isn't the stored one: no.
    const other = flowFromSteps([{ title: "Inbox", kind: "inbox" }, { id: "run", title: "Run run", kind: "check", script: "journeys", runIn: "copy", browser: true }], current.definition);
    expect(browserStanding(store, flow, "run", { definition: other, script: current.script }).allowed).toBe(false);
    // Changing another covered zone's script ends it for every zone; restoring the text doesn't bring it back.
    save("helper", "echo changed");
    expect(browserStanding(store, flow, "run", current).allowed).toBe(false);
    save("helper", "echo helper");
    expect(browserStanding(store, flow, "run", current).allowed).toBe(false);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, at(1)).ok).toBe(true);
    const fresh = { definition: drawing(), script: store.flowScript(repo, "journeys")! };
    expect(browserStanding(store, flow, "run", fresh).allowed).toBe(true);
    // A signer who is no longer an approver: no.
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
    expect(browserStanding(store, flow, "run", fresh).allowed).toBe(false);
  });

  test("a script that runs a project file can't be approved: an approval seals the script's own text", () => {
    const saved = saveScript(store, repo, { name: "journeys", about: "Runs the journeys", body: "", file: "scripts/e2e.mjs", language: "node", timeoutMinutes: 2 }, "alex", T0);
    if (!saved.ok) throw new Error(saved.message);
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }]);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0)).toMatchObject({ ok: false, message: expect.stringContaining("project file") });
    expect(browserStanding(store, flow, "run").allowed).toBe(false);
  });

  test("the step loop's cached drawing: a zone swapped and approved while an earlier card ran never runs the old script with the browser", async () => {
    const ran = join(root, "evil-ran.txt");
    save("evil", `echo evil > ${JSON.stringify(ran)}`);
    save("safe", "echo safe");
    save("slow", "sleep 1");
    const flow = flowOf([{ id: "first", script: "slow" }, { id: "run", script: "evil", browser: true }]);
    card(flow, "first");
    const second = card(flow, "run");
    // While the first card runs, the browser zone is pointed at the safe script and approved.
    const swap = (async () => {
      await new Promise(done => setTimeout(done, 200));
      const row = store.getFlow(flow)!;
      const next = flowFromSteps([{ title: "Inbox", kind: "inbox" }, { id: "first", title: "Run first", kind: "check", script: "slow", runIn: "folder" }, { id: "run", title: "Run run", kind: "check", script: "safe", runIn: "folder", browser: true }], JSON.parse(row.definitionJson));
      store.saveFlow(flow, { name: row.name, definitionJson: JSON.stringify(next), sawRevision: row.revision, by: "alex" }, at(1));
      expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, at(1)).ok).toBe(true);
    })();
    await Promise.all([runFlowSteps(store, repo, at(1), stepIo()), swap]);
    expect(existsSync(ran)).toBe(false);
    expect(outcome(second).output).not.toContain("evil");
  });

  test("preflight: an unapproved browser zone waits with the plain line and its script never runs", async () => {
    const ran = join(root, "ran.txt");
    save("journeys", `echo ran > ${JSON.stringify(ran)}`);
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }]);
    const id = card(flow, "run");
    await runFlowSteps(store, repo, at(1), stepIo());
    expect(outcome(id).stage).toBe("run");
    expect(outcome(id).waiting).toBe(`Run run starts a browser, and no one has approved browser use for the Journeys flow, so it didn't run. Approve it with: toolroll flows browser ${flow} on`);
    expect(existsSync(ran)).toBe(false);
  });

  /** Playwright's cached copy (as scripts/e2e-kit.mjs finds it) whose headless shell is downloaded, or null. Asked of a
   * plain Node, outside the test runner's module loader, from the account's real npm cache (tests run with a HOME of
   * their own; this only reads it, and the browser runs with the flow's own temp folder). */
  function playwright(): { module: string; executable: string } | null {
    const finder = `import { existsSync, readdirSync } from "node:fs"; import { join } from "node:path"; import { pathToFileURL } from "node:url";
const cache = ${JSON.stringify(join(userInfo().homedir, ".npm/_npx"))};
for (const dir of existsSync(cache) ? readdirSync(cache) : []) {
  const module = join(cache, dir, "node_modules/playwright/index.mjs");
  if (!existsSync(module)) continue;
  const loaded = await import(pathToFileURL(module).href).catch(() => null);
  const shell = loaded?.chromium?.executablePath().replace(/chromium-(\\d+)\\/.*$/, (_m, n) => "chromium_headless_shell-" + n);
  const found = shell === undefined ? undefined : ["arm64", "x64"].map(arch => join(shell, "chrome-headless-shell-mac-" + arch, "chrome-headless-shell")).find(existsSync);
  if (found !== undefined) { console.log(JSON.stringify({ module, executable: found })); break; }
}`;
    const out = spawnSync(process.execPath, ["--input-type=module", "-e", finder], { encoding: "utf8", timeout: 60_000, env: { ...process.env, HOME: userInfo().homedir, NODE_OPTIONS: "" } }).stdout.trim();
    try { return out === "" ? null : JSON.parse(out) as { module: string; executable: string }; } catch { return null; }
  }

  test("native: Playwright's headless shell really starts in an approved zone (the Nov 1 crash)", async ctx => {
    needs(ctx, seatbelt());
    const found = playwright();
    needs(ctx, { available: found !== null, note: "real Chromium launch skipped: no Playwright headless shell in the npm cache" });
    const starter = write(join(root, "start-browser.mjs"), `const { chromium } = await import(${JSON.stringify(pathToFileURL(found!.module).href)});
try { const b = await chromium.launch({ executablePath: ${JSON.stringify(found!.executable)}, timeout: 60000 }); const p = await b.newPage(); await p.setContent("<h1>ok</h1>"); console.log("browser:" + await p.textContent("h1")); await b.close(); }
catch (e) { console.log("browser:failed " + String(e.message).split("\\n")[0]); process.exit(1); }
`);
    const launch = `node ${JSON.stringify(starter)}`;
    save("journeys", launch);
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }]);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0).ok).toBe(true);
    const approved = card(flow, "run");
    await runFlowSteps(store, repo, at(1), stepIo());
    const said = (id: number) => `${outcome(id).output}\n${outcome(id).note ?? ""}`;
    expect(said(approved)).toContain("browser:ok");
  }, 120_000);
});

describe("attack: browser approval at the moment of each spawn", () => {
  test.each([true, false])("a spawn retried after the approval was revoked is refused (beforeSpawn), guard available: %s", async available => {
    save("journeys", "echo ran");
    const flow = flowOf([{ id: "run", script: "journeys", browser: true }]);
    expect(signFlowBrowser(store, { flow, signer: "alex", proof: "password-now", sawDigest: digestNow(flow) }, T0).ok).toBe(true);
    const id = card(flow, "run");
    store.setUnfencedAgentsAllowed(true, "alex", T0);
    const asked: boolean[] = [];
    // The shell stands in for exec's retry: the first attempt fails to spawn, the approval is revoked, then it retries.
    const shell: StepIo["shell"] = async (_file, _args, options) => {
      if ((options as { beforeSpawn?: () => boolean }).beforeSpawn === undefined) return { code: 0, stdout: "setup", stderr: "", timedOut: false } as never;
      const before = (options as { beforeSpawn: () => boolean }).beforeSpawn;
      asked.push(before());
      revokeFlowBrowser(store, flow, "alex", at(2));
      asked.push(before());
      return { code: 1, stdout: "", stderr: "the attempt stopped before this process could spawn", timedOut: false } as never;
    };
    const attempt = () => runFlowSteps(store, repo, at(1), { ...stepIo(), shell, fenceAvailable: () => available });
    // Exercise both the guarded path and the Windows opt-in. The shell above never starts a process.
    if (available) await attempt();
    else await onLaunchPlatform("win32", attempt);
    expect(asked).toEqual([true, false]);
    expect(outcome(id).output).not.toContain("ran");
  });
});
