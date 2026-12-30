/**
 * `toolroll flows`: flows set up and read from a terminal under the
 * console's rules. Reads need no login; every write is an approver's,
 * previews until --yes where it must, and is a line in the ledger.
 */
import { saveRepos } from "./repos.js";
import { verifyApproverStanding } from "./principal.js";
import { afterEach, beforeEach, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { setupKey } from "./task-setup.js";
import { runOperate, writeLoginFileDurably } from "./operate.js";
import { envelopeProblems } from "./contracts/cli.js";
import { main } from "./cli.js";
import { advanceFlows } from "./flow-engine.js";
import { flowFromSteps } from "./flows.js";
import { browserStanding, liveBrowserGrant } from "./flow-browser.js";
import { saveScript } from "./flow-scripts.js";
import { compileWorkflowDraft, prepareDynamic, presetDraft, startDynamic } from "./workflow-draft.js";

const NOW = new Date("2026-09-30T12:00:00.000Z");
let dir: string, file: string, repo: string, other: string, alex: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-flows-cli-")));
  file = join(dir, "orders.db");
  repo = join(dir, "shop");
  other = join(dir, "elsewhere");
  mkdirSync(repo);
  mkdirSync(other);
  const store = openStore(file);
  const made = addApprover(store, "alex", NOW);
  if (!made.ok) throw new Error("alex");
  alex = made.token;
  store.upsertProject(repo, "shop", NOW);
  store.close();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Answer = { code: number; out: string; body: Record<string, any> };
async function flows(argv: string[], options: Parameters<typeof runOperate>[3] = {}): Promise<Answer> {
  const lines: string[] = [];
  const code = await runOperate("flows", [...argv, "--json"], line => { lines.push(line); }, { databaseFile: file, now: NOW, ...options });
  const out = lines.join("\n");
  return { code, out, body: JSON.parse(out) as Record<string, any> };
}
const me = ["--as", "alex", "--token"];
const as = () => [...me, alex];
function stepsFile(steps: unknown): string {
  const path = join(dir, `steps-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(steps));
  return path;
}
function look<T>(read: (store: Store) => T): T {
  const store = openStore(file);
  try { return read(store); } finally { store.close(); }
}
test("task add accepts setup choices and refuses unavailable choices without filing a different task", async () => {
  const send = (planning: string, communication: string) => runOperate("task", ["add", "Fix tax", "--repo", repo, "--planning", planning,
    "--communication", communication, "--json", ...as()], () => {}, { databaseFile: file, now: NOW });
  await saveRepos(join(dir, "repos.json"), [repo]);
  expect(await send("dynamic", "crew")).not.toBe(0);
  expect(await send("dynamic", "isolated")).not.toBe(0);
  expect(look(store => store.handle.prepare("SELECT 1 FROM task LIMIT 1").get())).toBeUndefined();
  look(store => {
    const generation = store.accountOf("alex")!.generation;
    const person = verifyApproverStanding(store, "alex", generation, [repo]);
    if (!person.ok) throw Error("identity");
    store.mintLeadSession({ approver: "alex", approverGeneration: generation, credentialKey: "fixture",
      ceilingMicrousd: 1000000, ceilingDigest: person.who.ceilingDigest, termsDigest: "fixture" }, NOW);
  });
  expect(await send("dynamic", "isolated")).toBe(0);
  expect(look(store => store.handle.prepare("SELECT context_json FROM lead_queue LIMIT 1").get()?.["context_json"])).toContain('"planning":"dynamic"');
  expect(await send("auto", "isolated")).toBe(0);
});

test("task new and imports use the remembered person's project setup without --as", async () => {
  await saveRepos(join(dir, "repos.json"), [repo]);
  writeLoginFileDurably(join(dir, "up-login.txt"), "alex", alex);
  look(store => {
    store.upsertProject(repo, "shop", NOW, { remoteUrl: "git@github.com:acme/shop.git" });
    const generation = store.accountOf("alex")!.generation;
    const person = verifyApproverStanding(store, "alex", generation, [repo]);
    if (!person.ok) throw Error("identity");
    store.mintLeadSession({ approver: "alex", approverGeneration: generation, credentialKey: "fixture",
      ceilingMicrousd: 1000000, ceilingDigest: person.who.ceilingDigest, termsDigest: "fixture" }, NOW);
    store.recordInstallationFact(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), NOW);
  });
  const url = "https://github.com/acme/shop/issues/7";
  const issue = { number: 7, title: "Check totals", body: "Round cents.", html_url: url, user: { login: "someone" } };
  const send = (...words: string[]) => runOperate("task", ["new", ...words, "--repo", repo], () => {}, {
    databaseFile: file, now: NOW, easySeams: { terminal: true, agent: false, confirm: async () => true, askHidden: async () => alex,
      github: { gh: "/usr/bin/gh", exec: async () => ({ code: 0, stdout: JSON.stringify(issue), stderr: "" }) } },
  });
  expect(await send("Fix tax")).toBe(0);
  const queued = () => look(store => store.handle.prepare("SELECT context_json FROM lead_queue ORDER BY message LIMIT 3").all());
  expect(queued()).toHaveLength(1);
  expect(await send("--from", url)).toBe(0);
  expect(queued()).toHaveLength(2);
  for (const row of queued()) expect(JSON.parse(String(row["context_json"])).setup).toMatchObject({ planning: "dynamic", planningBy: "project" });
  expect(look(store => store.handle.prepare("SELECT 1 FROM task LIMIT 1").get())).toBeUndefined();
  // The issue's own words go beside the message as a quotation, with the import's record, and never as what the person said.
  const { imported } = JSON.parse(String(queued()[1]!["context_json"]));
  expect(imported).toMatchObject({ name: "Work on acme/shop issue #7", source: { verified: "github-import", external: { id: "acme/shop#7", url } } });
  expect(imported.goal).toContain("> Check totals");
  const said = look(store => store.handle.prepare("SELECT m.text FROM lead_queue q JOIN lead_message m ON m.id=q.message ORDER BY q.message DESC LIMIT 1").get()?.["text"]);
  expect(said).toBe("Work on acme/shop issue #7\n\n" + url);
  // With no Lead conversation, a default can't have its workflow: the item is filed the ordinary way. A choice made here is refused.
  look(store => store.handle.prepare("UPDATE lead_session SET ended_at=?").run(NOW.toISOString()));
  expect(await send("--from", url, "--planning", "dynamic")).not.toBe(0);
  const tasks = () => look(store => store.handle.prepare("SELECT filed_via FROM task_ref").all().map(row => row["filed_via"]));
  expect(tasks()).toEqual([]);
  expect(await send("--from", url)).toBe(0);
  expect(tasks()).toEqual(["issue-import"]);
});

test("task new reads the default of whoever signs in, when several people could", async () => {
  await saveRepos(join(dir, "repos.json"), [repo]);
  look(store => {
    if (!addApprover(store, "bea", NOW, { name: "alex", token: alex }).ok) throw Error("bea");
    const generation = store.accountOf("alex")!.generation;
    const person = verifyApproverStanding(store, "alex", generation, [repo]);
    if (!person.ok) throw Error("identity");
    store.mintLeadSession({ approver: "alex", approverGeneration: generation, credentialKey: "fixture",
      ceilingMicrousd: 1000000, ceilingDigest: person.who.ceilingDigest, termsDigest: "fixture" }, NOW);
    store.recordInstallationFact(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), NOW);
  });
  const lines: string[] = [];
  const code = await runOperate("task", ["new", "Fix tax", "--repo", repo], line => { lines.push(line); }, { databaseFile: file, now: NOW,
    easySeams: { terminal: true, agent: false, ask: async () => "alex", askHidden: async () => alex, confirm: async () => false } });
  expect(code, lines.join("\n")).toBe(0);
  expect(lines.join("\n")).toContain("Sent to the Lead for review.");
  expect(look(store => store.handle.prepare("SELECT 1 FROM task LIMIT 1").get())).toBeUndefined();
});

test.each([["auto", "auto"], ["auto", "crew"], ["dynamic", "auto"], ["dynamic", "crew"]] as const)(
  "a project default of %s planning and %s chat never refuses a task that didn't ask for it", async (planning, communication) => {
    await saveRepos(join(dir, "repos.json"), [repo]);
    writeLoginFileDurably(join(dir, "up-login.txt"), "alex", alex);
    look(store => store.recordInstallationFact(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning, communication } } }), NOW));
    const lines: string[] = [];
    const send = (title: string, ...more: string[]) => runOperate("task", ["add", title, "--repo", repo, "--json", ...as(), ...more], line => { lines.push(line); }, { databaseFile: file, now: NOW });
    const titles = () => look(store => store.handle.prepare("SELECT title FROM task ORDER BY title").all().map(row => row["title"]));
    expect(await send("Fix tax"), lines.join("\n")).toBe(0);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: true, task: { title: "Fix tax" } });
    const typed = (answer: string, ...more: string[]) => runOperate("task", ["new", "Round totals", "--repo", repo, ...more], () => {}, { databaseFile: file, now: NOW,
      easySeams: { terminal: true, agent: false, askHidden: async () => answer, confirm: async () => true } });
    // A wrong password still files nothing.
    expect(await typed("wrong", "--as", "alex", "--token", "wrong")).not.toBe(0);
    expect(titles()).toEqual(["Fix tax"]);
    expect(await typed(alex)).toBe(0);
    expect(titles()).toEqual(["Fix tax", "Round totals"]);
    // Asked for by name, a workflow that can't start is still refused, and nothing is filed in its place.
    expect(await send("Sort receipts", "--planning", "dynamic")).not.toBe(0);
    expect(await send("Sort receipts", "--communication", "crew")).not.toBe(0);
    expect(titles()).toEqual(["Fix tax", "Round totals"]);
  });

test("a task already sent to the Lead isn't filed a second time when its command is repeated later", async () => {
  await saveRepos(join(dir, "repos.json"), [repo]);
  look(store => {
    const generation = store.accountOf("alex")!.generation;
    const person = verifyApproverStanding(store, "alex", generation, [repo]);
    if (!person.ok) throw Error("identity");
    store.mintLeadSession({ approver: "alex", approverGeneration: generation, credentialKey: "fixture",
      ceilingMicrousd: 1000000, ceilingDigest: person.who.ceilingDigest, termsDigest: "fixture" }, NOW);
    store.recordInstallationFact(setupKey("alex", repo), JSON.stringify({ setups: { project: { planning: "dynamic", communication: "isolated" } } }), NOW);
  });
  const said: string[] = [];
  const send = () => runOperate("task", ["add", "Fix tax", "--repo", repo, "--json", "--key", "once", ...as()], line => { said.push(line); }, { databaseFile: file, now: NOW });
  expect(await send()).toBe(0);
  const answer = JSON.parse(said.join("\n"));
  expect(answer).toMatchObject({ ok: true, queued: true, messageId: expect.any(Number) });
  expect(envelopeProblems(answer)).toEqual([]);
  look(store => store.handle.prepare("UPDATE lead_session SET ended_at=?").run(NOW.toISOString()));
  expect(await send()).not.toBe(0);
  expect(look(store => store.handle.prepare("SELECT 1 FROM task LIMIT 1").get())).toBeUndefined();
});

const ledger = () => look(store => store.handle.prepare("SELECT actor, repo, action, outcome, source, detail FROM action_ledger WHERE action LIKE 'flows %' ORDER BY id").all());

test("create previews without --yes, then makes the flow from a template and records it in the ledger", async () => {
  const preview = await flows(["create", "--repo", repo, "--name", "Fixes", "--template", "coding", ...as()]);
  expect(preview.code).toBe(0);
  expect(preview.body).toMatchObject({ ok: true, command: "flows create", applied: false, title: "Create the Fixes flow in shop" });
  expect(preview.body.terms.join("\n")).toContain("usual approvals");
  expect(look(store => store.listFlows([repo]))).toEqual([]);
  expect(ledger()).toEqual([]);

  const made = await flows(["create", "--repo", repo, "--name", "Fixes", "--template", "coding", "--yes", ...as()]);
  expect(made.body).toMatchObject({ ok: true, applied: true, flow: { name: "Fixes", repo, owner: "alex" } });
  expect(look(store => store.listFlows([repo]).map(one => one.name))).toEqual(["Fixes"]);
  expect(ledger()).toEqual([{ actor: "alex", repo, action: "flows create", outcome: "accepted", source: "request", detail: `command line · flow #${made.body.flow.id}` }]);

  const listed = await flows(["list", "--repo", repo]);
  expect(listed.body.flows).toEqual([expect.objectContaining({ id: made.body.flow.id, name: "Fixes", project: "shop", triggers: 0, cardsWaiting: 0 })]);
  expect(listed.body.flows[0].zones.length).toBeGreaterThan(1);
});

test("a draft review authorizes a single CLI run with that goal and budget", async () => {
  for (const phase of ["plan", "build", "review"] as const) look(store => store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", NOW));
  const draft = { preset: "refactor", caps: { steps: 6, parallel: 1, items: 2, rounds: 1, runs: 3, spendMicrousd: 500000, minutes: 10 },
    steps: [{ id: "fix", title: "Fix", kind: "task", prompt: "Correct the tax amount.", agent: "claude", model: "sonnet" }] };
  const start = (goal: string, digest?: string) => flows(["create", "--name", "Checkout", "--repo", repo, "--steps",
    stepsFile({ goal, draft }), ...as(), ...(digest ? ["--yes", "--digest", digest] : [])]);
  const preview = await start("Check totals.");
  expect(preview.body).toMatchObject({ applied: false, digest: expect.any(String) });
  const code = preview.body.digest;
  expect((await start("Change shipping.", code)).code).not.toBe(0);
  expect((await start("Check totals.", code)).body).toMatchObject({ applied: true, flow: 1, card: 1 });
  expect((await start("Check totals.", code)).code).not.toBe(0);
  expect(look(store => store.listFlows([repo]))).toHaveLength(1);
  look(store => advanceFlows(store, repo, new Date(NOW.getTime() + 600000)));
  const raise = (minutes: number, digest?: string) => flows(["edit", "1", "--steps", stepsFile({ limits: 1, revision: 1,
    caps: { ...draft.caps, minutes } }), ...as(), ...(digest ? ["--yes", "--digest", digest] : [])]);
  const change = await raise(15);
  expect(change.body).toMatchObject({ applied: false, digest: expect.any(String) });
  expect((await raise(20, change.body.digest)).code).not.toBe(0);
  expect((await raise(15, change.body.digest)).body).toMatchObject({ applied: true, revision: 2 });
});

test("writes need an approver's credentials; reads don't", async () => {
  const bare = await flows(["create", "--repo", repo, "--name", "Fixes", "--template", "coding", "--yes"]);
  expect(bare).toMatchObject({ code: 3, body: { ok: false, reason: "unauthenticated" } });
  const wrong = await flows(["create", "--repo", repo, "--name", "Fixes", "--template", "coding", "--yes", ...me, "not-it"]);
  expect(wrong).toMatchObject({ code: 3, body: { ok: false, reason: "unauthenticated" } });
  expect(look(store => store.listFlows([repo]))).toEqual([]);
  expect((await flows(["list"])).body).toMatchObject({ ok: true, flows: [] });
});

test("refuses an unknown project, invalid steps and a merge without a decision before it", async () => {
  const unknown = await flows(["create", "--repo", other, "--name", "X", "--template", "coding", "--yes", ...as()]);
  expect(unknown).toMatchObject({ code: 3, body: { reason: "unknown-project" } });
  const notSteps = await flows(["create", "--repo", repo, "--name", "X", "--steps", stepsFile({ nope: true }), "--yes", ...as()]);
  expect(notSteps.body).toMatchObject({ reason: "invalid-steps", message: "steps: must be an array (got an object)" });
  const merge = await flows(["create", "--repo", repo, "--name", "Ship", "--yes", ...as(), "--steps", stepsFile([
    { id: "build", title: "Build", kind: "task" },
    { id: "pr", title: "Open PR", kind: "pull-request", merge: "squash" },
  ])]);
  expect(merge.body).toMatchObject({ ok: false, reason: "invalid-steps" });
  expect(merge.body.message).toContain("must come before it on every path");
  const both = await flows(["create", "--repo", repo, "--name", "X", "--template", "coding", "--steps", stepsFile([]), ...as()]);
  expect(both).toMatchObject({ code: 2, body: { reason: "usage" } });
  expect(look(store => store.listFlows([repo]))).toEqual([]);
  expect(ledger().map((one: any) => [one.outcome, one.detail])).toEqual([
    ["refused", "command line · unknown-project"], ["refused", "command line · invalid-steps"], ["refused", "command line · invalid-steps"],
  ]);
});

test("create --steps takes the lead's step format; show --json gives zones, paths and triggers; edit keeps zones by id", async () => {
  const steps = stepsFile({ steps: [
    { id: "build", title: "Build", kind: "task" },
    { id: "review", title: "Review", kind: "approval", decider: "me" },
    { id: "pr", title: "Open PR", kind: "pull-request", merge: "squash" },
  ] });
  const made = await flows(["create", "--repo", repo, "--name", "Ship", "--steps", steps, "--yes", ...as()]);
  expect(made.code).toBe(0);
  const id = String(made.body.flow.id);
  const shown = await flows(["show", id]);
  expect(shown.body.flow.start).toBe("build");
  expect(shown.body.flow.zones).toEqual([
    expect.objectContaining({ id: "build", kind: "task", next: "review", ifFails: null }),
    expect.objectContaining({ id: "review", kind: "approval", next: "pr", ifFails: "build", decider: "alex" }),
    expect.objectContaining({ id: "pr", kind: "pull-request", merge: "squash", next: "done", ifFails: "build" }),
    expect.objectContaining({ id: "done", kind: "done", next: null, ifFails: null }),
  ]);
  expect(shown.body.flow.triggers).toEqual([]);

  const edit = stepsFile([{ id: "build", title: "Build it", kind: "task" }, { id: "review", title: "Review", kind: "approval" }]);
  const preview = await flows(["edit", id, "--steps", edit, "--name", "Shipping", ...as()]);
  expect(preview.body).toMatchObject({ applied: false, revision: 1 });
  expect(preview.body.terms[0]).toBe("Renames it to Shipping.");
  expect(preview.body.terms.join("\n")).toContain("Removes Open PR");
  expect(look(store => store.getFlow(Number(id))!.name)).toBe("Ship");
  const saved = await flows(["edit", id, "--steps", edit, "--name", "Shipping", "--yes", ...as()]);
  expect(saved.body.flow).toMatchObject({ name: "Shipping", revision: 2 });
  expect(saved.body.flow.zones.map((one: { title: string }) => one.title)).toEqual(["Build it", "Review", "Done"]);
  expect((await flows(["edit", id, "--steps", edit, "--yes", ...as()])).body).toMatchObject({ ok: false, reason: "no-change" });
  expect((await flows(["edit", id, "--steps", stepsFile([{ kind: "check", title: "Test" }]), "--yes", ...as()])).body).toMatchObject({ reason: "invalid-steps" });
});

test("trigger add previews and adds every kind, schedule scripts included; pause, resume, check and remove", async () => {
  const made = await flows(["create", "--repo", repo, "--name", "Nightly", "--template", "research", "--yes", ...as()]);
  const id = String(made.body.flow.id);
  const schedule = '{"kind":"schedule","schedule":"daily 09:00","title":"Standup"}';
  const preview = await flows(["trigger", "add", id, schedule, ...as()]);
  expect(preview.body).toMatchObject({ applied: false, trigger: { kind: "schedule", title: "Standup" } });
  expect(look(store => store.flowTriggers(Number(id)))).toEqual([]);
  const added = await flows(["trigger", "add", id, schedule, "--yes", ...as()]);
  expect(added.body).toMatchObject({ applied: true, said: "Trigger added." });
  const trigger = String(added.body.triggerId);

  // A schedule's script: saved to the project first, then named.
  const body = join(dir, "orders.sh");
  writeFileSync(body, "echo 'Order 12 is late'\n");
  const script = await flows(["script", "save", "--repo", repo, "--name", "late-orders", "--body", body, "--about", "Lists late orders", ...as()]);
  expect(script.body).toMatchObject({ ok: true, script: { name: "late-orders", version: 1, language: "shell" } });
  const fromFile = await flows(["script", "save", "--repo", repo, "--name", "enrich", "--file", "scripts/enrich.py", "--language", "python", "--about", "Adds details", "--timeout-minutes", "5", ...as()]);
  expect(fromFile.body).toMatchObject({ ok: true, script: { name: "enrich", file: "scripts/enrich.py", language: "python", timeoutMinutes: 5 } });
  expect((await flows(["script", "save", "--repo", repo, "--name", "Bad Name", "--body", body, "--about", "x", ...as()])).body).toMatchObject({ reason: "invalid-script" });
  expect((await flows(["script", "save", "--repo", other, "--name", "x", "--body", body, "--about", "x", ...as()])).body).toMatchObject({ reason: "unknown-project" });
  const scripted = await flows(["trigger", "add", id, '{"kind":"schedule","schedule":"daily 07:00","script":"late-orders"}', "--yes", ...as()]);
  expect(scripted.body.applied).toBe(true);

  // A webhook: its secret address is shown once.
  const hook = await flows(["trigger", "add", id, '{"kind":"webhook","title":"Posted"}', "--yes", ...as()]);
  expect(hook.body.reveal.path).toMatch(/^\/hooks\/flow\/[A-Za-z0-9_-]+$/);
  // Settings from a file, and a GitHub trigger checked now through gh.
  const settings = join(dir, "trigger.json");
  writeFileSync(settings, JSON.stringify({ kind: "github", repo: "acme/shop", watch: "pulls" }));
  const github = await flows(["trigger", "add", id, settings, "--yes", ...as()]);
  expect(github.body.applied).toBe(true);
  const asked: string[][] = [];
  const checked = await flows(["trigger", "check", id, String(github.body.triggerId), ...as()], { flowTriggerIo: { gh: async (_file, args) => { asked.push([...args]); return { code: 0, stdout: "[]", stderr: "", timedOut: false, notFound: false }; } } });
  expect(checked.body).toMatchObject({ ok: true, applied: true });
  expect(asked[0]).toContain("repos/acme/shop/pulls?state=open&sort=created&direction=desc&per_page=30");
  expect((await flows(["trigger", "check", id, trigger, ...as()])).body).toMatchObject({ ok: false, reason: "check-failed" });

  expect((await flows(["trigger", "add", id, '{"kind":"schedule","schedule":"daily 09:00","title":"x","zone":"nowhere"}', "--yes", ...as()])).body).toMatchObject({ reason: "invalid-trigger", message: "zone: this flow has no zone called nowhere" });
  expect((await flows(["trigger", "pause", id, trigger, ...as()])).body.said).toBe("Trigger paused.");
  expect((await flows(["show", id])).body.flow.triggers.find((one: { id: number }) => String(one.id) === trigger)).toMatchObject({ state: "paused", kind: "schedule" });
  expect((await flows(["trigger", "resume", id, trigger, ...as()])).body.said).toBe("Trigger on again.");
  expect((await flows(["trigger", "remove", id, trigger, ...as()])).body.said).toBe("Trigger removed.");
  expect((await flows(["trigger", "pause", id, trigger, ...as()])).body).toMatchObject({ reason: "unknown-trigger" });
  const shown = await flows(["show", id]);
  expect(shown.body.flow.triggers.map((one: { kind: string }) => one.kind)).toEqual(["schedule", "webhook", "github"]);
  expect(ledger().filter((one: any) => one.action === "flows trigger add" && one.outcome === "accepted")).toHaveLength(4);
});

test("card add starts in the first zone or a named one; archive previews, then archives", async () => {
  const made = await flows(["create", "--repo", repo, "--name", "Replies", "--template", "email-replies", "--yes", ...as()]);
  const id = String(made.body.flow.id);
  const zones = made.body.flow.zones as { id: string; title: string }[];
  const card = await flows(["card", "add", id, "--title", "Do you ship to Canada?", "--description", "From sam@example.com", ...as()]);
  expect(card.body).toMatchObject({ ok: true, card: { title: "Do you ship to Canada?" } });
  const named = await flows(["card", "add", id, "--title", "Refund", "--zone", zones[1]!.title, ...as()]);
  expect(named.body.card.zone).toBe(zones[1]!.id);
  expect((await flows(["card", "add", id, "--title", "Lost", "--zone", "nowhere", ...as()])).body).toMatchObject({ reason: "unknown-zone" });
  expect((await flows(["card", "add", "999", "--title", "Lost", ...as()])).body).toMatchObject({ reason: "unknown-flow" });
  expect((await flows(["show", id])).body.flow.cards.map((one: { title: string }) => one.title).sort()).toEqual(["Do you ship to Canada?", "Refund"]);

  const preview = await flows(["archive", id, ...as()]);
  expect(preview.body).toMatchObject({ applied: false, title: "Archive the Replies flow" });
  expect((await flows(["list"])).body.flows).toHaveLength(1);
  expect((await flows(["archive", id, "--yes", ...as()])).body).toMatchObject({ applied: true });
  expect((await flows(["list"])).body.flows).toEqual([]);
  expect((await flows(["show", id])).body).toMatchObject({ ok: false, reason: "unknown-flow" });
});

test("a starter flow switches on with its trigger through the same door as onboarding", async () => {
  const preview = await flows(["create", "--repo", repo, "--template", "overnight", ...as()]);
  expect(preview.body).toMatchObject({ applied: false, starter: "overnight" });
  const on = await flows(["create", "--repo", repo, "--template", "overnight", "--yes", ...as()]);
  expect(on.body.flow.triggers).toHaveLength(1);
  expect((await flows(["create", "--repo", repo, "--template", "overnight", "--yes", ...as()])).body).toMatchObject({ reason: "already-on" });
  // Not on GitHub, so a GitHub starter can't watch it.
  expect((await flows(["create", "--repo", repo, "--template", "issue-task", "--yes", ...as()])).body).toMatchObject({ reason: "blocked" });
});

test("the command contract includes flows", async () => {
  const lines: string[] = [];
  expect(await main(["contract", "--commands", "--json"], line => lines.push(line))).toBe(0);
  const rows = (JSON.parse(lines.join("\n")).commands as { invocation: string }[]).map(one => one.invocation);
  for (const verb of ["list", "show", "create", "edit", "trigger add", "trigger pause", "trigger resume", "trigger remove", "trigger check", "script save", "card add", "archive"]) expect(rows).toContain(`flows ${verb}`);
});

function approvalCard(): { flow: number; card: number } {
  return look(store => {
    const flow = store.createFlow({ repo, name: "Publish", by: "alex", definitionJson: JSON.stringify(flowFromSteps([
      { title: "Inbox", kind: "inbox" },
      { id: "draft", title: "Write it", kind: "draft", instructions: "Write {{card.title}}" },
      { id: "ok", title: "Publish to toolroll.dev?", kind: "approval", decider: "owner", ifFails: "Write it" },
      { id: "done", title: "Published", kind: "done" },
    ], null)) }, NOW);
    return { flow, card: store.addFlowCard({ flow, title: "Release notes", description: null, stage: "ok", by: "alex", byKind: "person" }, NOW) };
  });
}
const events = (card: number) => look(store => store.handle.prepare("SELECT from_stage, to_stage, outcome, actor, note FROM flow_event WHERE card=? AND outcome<>'created' ORDER BY id").all(card));

test("card approve moves a waiting approval card on as the console's Approve does, and is a line in the ledger", async () => {
  const { flow, card } = approvalCard();
  const bare = await flows(["card", "approve", String(flow), String(card)]);
  expect(bare).toMatchObject({ code: 3, body: { reason: "unauthenticated" } });
  const approved = await flows(["card", "approve", String(flow), String(card), ...as()]);
  expect(approved).toMatchObject({ code: 0, body: { ok: true, command: "flows card approve", applied: true, said: "Approved. Moved to Published." } });
  expect(events(card)).toEqual([{ from_stage: "ok", to_stage: "done", outcome: "approved", actor: "alex", note: null }]);
  expect(ledger()).toEqual([{ actor: "alex", repo, action: "flows card approve", outcome: "accepted", source: "request", detail: `command line · flow #${flow} card #${card} · Publish to toolroll.dev?` }]);
  // A second approve of the same card finds it has moved on: refused, and nothing else changes.
  const again = await flows(["card", "approve", String(flow), String(card), ...as()]);
  expect(again).toMatchObject({ code: 3, body: { ok: false } });
  expect(events(card)).toHaveLength(1);
  expect(ledger().at(-1)).toMatchObject({ action: "flows card approve", outcome: "refused" });
});

test("approving a drafted workflow's step leaves the step's name out of the ledger its project reads", async () => {
  const { flow, card } = look(store => {
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "alex", NOW);
    const review = prepareDynamic(store, repo, "Payroll", { goal: "Check payroll", draft: { preset: "bug-fix",
      caps: { steps: 2, parallel: 1, items: 1, rounds: 1, runs: 1, spendMicrousd: 1000000, minutes: 45 },
      steps: [{ id: "gate", title: "Trace the payroll gap", kind: "approval" }, { id: "fix", title: "Fix it", kind: "task", agent: "claude", model: "sonnet", prompt: "Fix the total." }] } }, "alex");
    const made = startDynamic(store, repo, "Payroll", "alex", review, NOW);
    advanceFlows(store, repo, NOW);
    return made;
  });
  expect(await flows(["card", "approve", String(flow), String(card), ...as()])).toMatchObject({ code: 0 });
  const lines = look(store => store.handle.prepare("SELECT detail FROM action_ledger").all()).map(row => String(row["detail"]));
  expect(lines).toContain(`command line · flow #${flow} card #${card}`);
  expect(lines.join("\n")).not.toContain("Trace the payroll gap");
});

test("card send-back needs a note, then returns the card with it, as the console's Send back does", async () => {
  const { flow, card } = approvalCard();
  expect(await flows(["card", "send-back", String(flow), String(card), ...as()])).toMatchObject({ code: 2, body: { reason: "usage" } });
  const back = await flows(["card", "send-back", String(flow), String(card), "--note", "Mention the new pricing.", ...as()]);
  expect(back).toMatchObject({ code: 0, body: { ok: true, command: "flows card send-back", said: "Sent back to Write it with your note." } });
  expect(events(card)).toEqual([{ from_stage: "ok", to_stage: "draft", outcome: "sent-back", actor: "alex", note: "Mention the new pricing." }]);
  expect(ledger()).toEqual([expect.objectContaining({ action: "flows card send-back", outcome: "accepted" })]);
});

test("a card approve by someone who isn't the decider is refused and changes nothing", async () => {
  const { flow, card } = approvalCard();
  const made = look(store => addApprover(store, "sam", NOW, { name: "alex", token: alex }));
  if (!made.ok) throw new Error("sam");
  const refused = await flows(["card", "approve", String(flow), String(card), "--as", "sam", "--token", made.token]);
  expect(refused).toMatchObject({ code: 3, body: { ok: false, message: "Only alex decides here." } });
  expect(events(card)).toEqual([]);
  expect(look(store => store.getFlowCard(card))).toMatchObject({ stage: "ok", state: "active" });
});

test("at a Person chooses step, card approve takes --option, through the console's choice door", async () => {
  const { flow, card } = look(store => {
    const flow = store.createFlow({ repo, name: "Triage", by: "alex", definitionJson: JSON.stringify(flowFromSteps([
      { id: "build", title: "Build", kind: "inbox" },
      { id: "choose", title: "What next?", kind: "choose", options: [{ label: "Ship it", goesTo: "Ship" }, { label: "Ignore", goesTo: "end" }] },
      { id: "ship", title: "Ship", kind: "inbox" },
    ], null)) }, NOW);
    return { flow, card: store.addFlowCard({ flow, title: "Checkout rounding", description: null, stage: "choose", by: "alex", byKind: "person" }, NOW) };
  });
  const missing = await flows(["card", "approve", String(flow), String(card), ...as()]);
  expect(missing).toMatchObject({ code: 2, body: { ok: false, reason: "choose-option" } });
  expect(missing.body.message).toContain("1 “Ship it”");
  expect(await flows(["card", "send-back", String(flow), String(card), "--option", "1", ...as()])).toMatchObject({ code: 2, body: { reason: "usage" } });
  const chosen = await flows(["card", "approve", String(flow), String(card), "--option", "ship it", ...as()]);
  expect(chosen).toMatchObject({ code: 0, body: { ok: true, said: "Ship it. Moved to Ship." } });
  expect(look(store => store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = 'flow choice'").all())).toEqual([{ outcome: "chosen", detail: `Triage · card ${card} · What next?: “Ship it” · via the command line` }]);
});

test("unattended on signs the owner's grant, show says until when, off revokes it, and both are in the ledger", async () => {
  const flow = look(store => {
    const id = store.createFlow({ repo, name: "Weekly upkeep", by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ id: "update", title: "Update them", kind: "task", instructions: "Update the outdated dependencies." }], null)) }, NOW);
    store.addFlowTrigger({ flow: id, kind: "schedule", configJson: JSON.stringify({ kind: "schedule", schedule: "monday 09:00", title: "Weekly upkeep", description: null, zone: null }), hookHash: null, cursor: null, nextAt: null, by: "alex" }, NOW);
    return id;
  });
  expect((await flows(["unattended", String(flow), "on", "--days", "9", ...as()])).body).toMatchObject({ ok: false, reason: "usage", message: "Choose 1 to 7 days: it always ends." });
  expect((await flows(["unattended", String(flow), "sideways", ...as()])).code).toBe(2);
  const on = await flows(["unattended", String(flow), "on", "--days", "3", "--budget", "2.50", "--runs", "2", ...as()]);
  expect(on.body).toMatchObject({ ok: true, command: "flows unattended", applied: true, unattended: { until: "2026-10-03T12:00:00.000Z", signedBy: "alex", budgetMicrousd: 2_500_000, dailyRunCap: 2, runsToday: 0 } });
  const shown = await flows(["show", String(flow)]);
  expect(shown.body.flow.unattended).toMatchObject({ until: "2026-10-03T12:00:00.000Z", signedBy: "alex" });
  expect(shown.body.flow.unattended.covers).toEqual(["“Weekly upkeep”, monday 09:00"]);
  const off = await flows(["unattended", String(flow), "off", ...as()]);
  expect(off.body).toMatchObject({ ok: true, applied: true, unattended: null });
  expect((await flows(["show", String(flow)])).body.flow.unattended).toBeNull();
  expect((await flows(["unattended", String(flow), "off", ...as()])).body).toMatchObject({ ok: false, reason: "not-on" });
  expect(ledger().filter(one => one["outcome"] === "accepted").map(one => one["action"])).toEqual(["flows unattended", "flows unattended"]);
  expect(look(store => store.handle.prepare("SELECT action FROM action_ledger WHERE action LIKE 'flow % on its own%' ORDER BY id").all().map(row => row["action"])))
    .toEqual(["flow runs on its own: signed", "flow stopped running on its own: revoked"]);
});


test("a remote run's API token never counts as the person's proof for a trigger from anyone (0.9.73 review, finding 2)", async () => {
  const { runFlowsCommand } = await import("./flows-cli.js");
  const { withRemote } = await import("./remote-run.js");
  const store = openStore(file);
  try {
    const id = store.createFlow({ repo, name: "Inbound", by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ id: "inbox", title: "Inbox", kind: "inbox" }], null)) }, NOW);
    const run = { account: "alex", scope: "act" as const, tokenName: "ci", source: "api" as const, secret: "remote-run-secret-0123456789abcdef", allows: () => true, lens: null, noteTask: () => {}, files: {} };
    const said: string[] = [];
    const context = (token: string) => ({ store, write: (line: string) => { said.push(line); }, json: true, clock: () => NOW, credentials: { name: "alex", token }, projects: [repo],
      configDir: dir, evidenceRoot: dir, triggerIo: {} }) as unknown as Parameters<typeof runFlowsCommand>[2];
    const anyone = JSON.stringify({ kind: "github", repo: "example/shop", watch: "issues", from: "anyone" });
    const yes = new Map<string, string | true>([["yes", true]]);
    // The remote token passes the approver check, but a trigger from anyone is refused and nothing is added.
    expect(await withRemote(run, () => runFlowsCommand(["trigger", "add", String(id), anyone], yes, context(run.secret)))).not.toBe(0);
    expect(said.at(-1)).toContain("takes your password");
    expect(store.flowTriggers(id)).toEqual([]);
    // A team-only trigger needs no step-up: the same token adds it.
    expect(await withRemote(run, () => runFlowsCommand(["trigger", "add", String(id), JSON.stringify({ kind: "github", repo: "example/shop", watch: "issues", from: "team" })], yes, context(run.secret)))).toBe(0);
    // The person's own password: the trigger from anyone is added.
    expect(await runFlowsCommand(["trigger", "add", String(id), anyone], yes, context(alex))).toBe(0);
    expect(store.flowTriggers(id).map(one => JSON.parse(one.configJson).from)).toEqual(["team", "anyone"]);
  } finally { store.close(); }
});

test("browser on previews its terms and digest, approves only the digest read with a person's password, and off revokes it", async () => {
  const flow = look(store => {
    if (!saveScript(store, repo, { name: "journeys", about: "Runs the journeys.", body: "npm run e2e", timeoutMinutes: 60 }, "alex", NOW).ok) throw new Error("script");
    return store.createFlow({ repo, name: "Nightly", by: "alex", definitionJson: JSON.stringify(flowFromSteps([{ id: "run", title: "Run the journeys", kind: "check", script: "journeys", browser: true }, { id: "done", title: "Done", kind: "done" }], null)) }, NOW);
  });
  const preview = await flows(["browser", String(flow), "on", ...as()]);
  expect(preview.body).toMatchObject({ ok: true, command: "flows browser", applied: false, zones: [{ zone: "run", script: "journeys" }] });
  expect(preview.body.terms[0]).toBe("Lets the journeys script (zone run) start Chromium. The script can use this computer and the network.");
  expect(look(store => liveBrowserGrant(store, flow))).toBeNull();
  expect((await flows(["browser", String(flow), "on", "--yes", ...as()])).body).toMatchObject({ ok: false, reason: "usage" });
  expect((await flows(["browser", String(flow), "on", "--yes", "--digest", "0".repeat(32), ...as()])).body).toMatchObject({ ok: false, reason: "refused" });
  expect((await flows(["browser", String(flow), "on", "--yes", "--digest", preview.body.digest, ...as()])).body).toMatchObject({ ok: true, applied: true, browser: { digest: preview.body.digest, signedBy: "alex" } });
  expect(look(store => browserStanding(store, flow, "run"))).toEqual({ allowed: true });
  expect(look(store => liveBrowserGrant(store, flow)?.proof)).toBe("password-now");
  expect((await flows(["browser", String(flow), "off", ...as()])).body).toMatchObject({ ok: true, applied: true, browser: null });
  expect(look(store => browserStanding(store, flow, "run").allowed)).toBe(false);
  expect((await flows(["browser", String(flow), "off", ...as()])).body).toMatchObject({ ok: false, reason: "not-on" });
});

test("a drafted workflow is listed, shown and exported only for the person it was drafted for; without a sign-in it isn't there", async () => {
  const target = { id: "claude", name: "Claude", model: "sonnet", models: ["sonnet"] };
  const input = presetDraft("bug-fix", target);
  input.steps[0]!.title = "Trace the payroll gap";
  const compiled = compileWorkflowDraft(input, [target]);
  if (!compiled.ok) throw Error(JSON.stringify(compiled.errors));
  const { bea, draft, card, ordinary } = look(store => {
    const added = addApprover(store, "bea", NOW, { name: "alex", token: alex });
    if (!added.ok) throw Error("bea");
    const made = store.createFlow({ repo, by: "alex", name: "Payroll rescue", definitionJson: JSON.stringify(compiled.definition) }, NOW);
    return { bea: added.token, draft: made, card: store.addFlowCard({ flow: made, title: "Payroll rescue", description: null, stage: compiled.definition.start, by: "alex", byKind: "person" }, NOW),
      ordinary: store.createFlow({ repo, by: "alex", name: "Weekly totals", definitionJson: JSON.stringify(flowFromSteps([{ title: "Check totals", kind: "inbox" }])) }, NOW) };
  });
  const names = async () => ((await flows(["list"])).body["flows"] as { name: string }[]).map(one => one.name).sort();
  const same = async (argv: (flow: number) => string[]) => {
    const hidden = await flows(argv(draft)), missing = await flows(argv(99_999));
    expect.soft([hidden.code, hidden.body], argv(draft).slice(0, 3).join(" ")).toEqual([missing.code, missing.body]);
  };
  const needs = async () => { const lines: string[] = []; await runOperate("needs", ["--json"], line => { lines.push(line); }, { databaseFile: file, now: NOW }); return lines.join(""); };
  look(store => store.handle.prepare("UPDATE flow SET definition_json=? WHERE id=?").run(JSON.stringify({ ...compiled.definition, start: "accept" }), draft));
  look(store => store.moveFlowCard(card, { to: "accept", outcome: "ok", actor: "alex" }, NOW));

  // No sign-in, then another approver's remembered one.
  for (const login of [null, "bea"]) {
    if (login !== null) writeLoginFileDurably(join(dir, "up-login.txt"), login, bea);
    expect.soft(await names()).toEqual(["Weekly totals"]);
    for (const read of ["show", "export"]) await same(flow => [read, String(flow)]);
    expect.soft(await needs()).not.toContain("Payroll rescue");
  }
  for (const write of [["edit", "--name", "Mine"], ["card add", "--title", "Hello"], ["unattended", "on"], ["browser", "off"]]) {
    await same(flow => [...write[0]!.split(" "), String(flow), ...write.slice(1), "--as", "bea", "--token", bea]);
  }
  await same(flow => ["trigger", "add", String(ordinary), JSON.stringify({ kind: "flow", flow }), "--as", "bea", "--token", bea]);

  rmSync(join(dir, "up-login.txt"));
  writeLoginFileDurably(join(dir, "up-login.txt"), "alex", alex);
  expect(await names()).toEqual(["Payroll rescue", "Weekly totals"]);
  expect((await flows(["show", String(draft)])).out).toContain("Trace the payroll gap");
  expect(await needs()).toContain("Payroll rescue");

  // Whoever may stop the project's work still can, and isn't told what it was.
  const preview = await flows(["archive", String(draft), "--as", "bea", "--token", bea]);
  const stopped = await flows(["archive", String(draft), "--yes", "--as", "bea", "--token", bea]);
  expect([preview.code, stopped.code]).toEqual([0, 0]);
  expect.soft(preview.out + stopped.out).not.toContain("Payroll rescue");
  expect(look(store => store.getFlow(draft)!.state)).toBe("archived");
});
