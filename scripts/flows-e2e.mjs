#!/usr/bin/env node
/**
 * Flows, end to end. A throwaway Toolroll instance — the real CLI,
 * the real console (`serve`) and the real worker loop (`watch`) — against a
 * real git repository, driven through a real browser (scripts/e2e-kit.mjs).
 * Every check waits for what a person would see, and reads the database only
 * as the oracle.
 *
 * Each journey is scripted or real-model. A scripted one tests Toolroll's own
 * behaviour (cards moving through zones, scripts, triggers, decisions) with the
 * model scripted (scripts/fixtures/scripted-provider.mjs); a real-model one
 * tests the model integration: the lead drawing flows and scripts from plain
 * words, Jev sorting, a card through a real plan and build.
 *
 *   npm run e2e:flows      (or: node scripts/flows-e2e.mjs [--group <name>] [--journeys scripted|real|all] [--skip-build] [--keep] [--only <pattern>] [--playwright <index.mjs>] [--output <dir>])
 *   node scripts/e2e-parallel.mjs scripts/flows-e2e.mjs      (every group at once, each in its own world)
 *   node scripts/flows-e2e.mjs --groups      (the groups and what each covers)
 *
 * The checks are in groups. Each group runs in a world of its own, so the
 * groups can run at once: every group starts with the first-run setup and ends
 * with the browser-error check, and a check that needs an earlier one is in its
 * group. With no --group, every check runs in one world, one after another.
 *
 * Needs: a built dist/, git, npm, `gh` logged in; for real-model journeys
 * `codex` logged in (or --real-provider claude), which spends a few subscription turns and
 * one real build. Everything it writes lives in a temporary folder (database,
 * login, worktrees, evidence); the installed Toolroll is never touched.
 */
import { accessSync, constants, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createGalleryFlow, assertNoHorizontalOverflow, untilHydrated, watchHydration, checkedEnv, flag, keyedHeaders, kitSave, groupList, mailSink, option, REAL_MODEL, SCRIPTED, Skip, world } from "./e2e-kit.mjs";

/** The groups, in the order they're listed, with how many journeys each has (the first-run setup included), how many of
 * those are real-model, and how many scripted ones every group shares (checked at the end of every run). */
const GROUPS = {
  build: { journeys: 4, real: 3, shared: 1, about: "The lead saves a script and draws a flow from plain words, and a card goes all the way through a real build" },
  lead: { journeys: 6, real: 2, shared: 1, about: "A drafted workflow is read to its end and approved, and The lead draws a sorting flow and a reply-and-approve flow from plain words" },
  steps: { journeys: 10, real: 1, shared: 1, about: "Weekly upkeep is made from its page, A workflow is edited as blocks, the next step is said, steps are added, copied, moved, deleted and brought back, Jev sorts through OpenRouter, a Draft step writes with the lead's agent, web request, email and tool steps reach outside, and a workflow carries on after Toolroll is killed in the middle of it" },
  triggers: { journeys: 10, real: 1, shared: 1, about: "A failing script and Insights, a script that waits for browser use until a person allows it, then a public form, a webhook, GitHub, a schedule, mentions, and the lead on where flows break" },
};
/** Not a group: the checks every group has (the first-run setup; the kit adds the browser-error check). */
const EVERY = "every";
const group = option("--group", null);
if (flag("--groups")) {
  const list = groupList(GROUPS);
  console.log(flag("--json") ? JSON.stringify(list) : list.map(one => `${one.name.padEnd(9)} ${String(one.journeys).padStart(2)} journeys (${one.real} real-model)  ${one.about}`).join("\n"));
  process.exit(0);
}
if (group !== null && !(group in GROUPS)) { console.error(`No group "${group}". The groups: ${Object.keys(GROUPS).join(", ")}`); process.exit(2); }
const skipBuild = flag("--skip-build");

// A flow's minutes pass this many times faster in this throwaway world (src/flow-clock.ts honors it only in one): the
// schedule trigger fires in seconds. Nothing is skipped; the same schedule runs, sooner.
const FLOW_SPEEDUP = 30;
const w = await world(group === null ? "flows" : `flows-${group}`, { groups: GROUPS, flowSpeedup: FLOW_SPEEDUP });
const { base, page, cli, rows, until, say, git, json, shot, script, repo, auth } = w;
// The same minimum age the server enforces (src/flow-triggers.ts), read from the build world() made.
const { FORM_MIN_AGE_MS } = await import("../dist/flow-triggers.js");
const root = w.root;
const alexPassword = w.passwords?.alex, samPassword = w.passwords?.sam;
const baseSha = w.listing ? null : git("rev-parse", "HEAD");
const flowView = id => json(`/flows/${id}?format=json`);
/** A check in its group (or in EVERY group), scripted or real-model: it runs when its group, or every group, runs and the
 * run takes its mode; what it needs is in the same group. */
function journey(name, mode, title, needs, body) {
  return w.check(title, needs, body, { mode, groups: name === EVERY ? Object.keys(GROUPS) : [name] });
}
/** Send the lead a message and wait for its reply; returns the reply's text and cards. */
const askLead = message => w.askLead(message, page);
async function confirmCard(reply, label) {
  const draft = reply.locator("[data-workflow]");
  if (await draft.count()) {
    await draft.click();
    const review = page.locator("[data-workflow-picker]");
    await review.getByRole("heading").filter({ hasText: label }).waitFor();
    await review.getByRole("button", { name: "Create workflow", exact: true }).click();
    const card = reply.locator('[data-card-state="confirmed"]');
    await card.waitFor();
    await review.getByText("Workflow created.", { exact: true }).waitFor();
    await review.getByRole("button", { name: "Done", exact: true }).click();
    const link = card.locator('a[href^="/flows/"]').first();
    return { card, href: await link.getAttribute("href") };
  }
  const card = await w.confirmCard(reply, label);
  const href = await card.locator('a:has-text("Open the flow")').first().getAttribute("href").catch(() => null);
  return { card, href };
}
const signIn = async (name, _password) => ({ page: await w.signIn(name) });

// ------------------------------------------------------------------ checks

await journey(EVERY, SCRIPTED, "Sign in and turn the lead chat on (first-run setup)", [], async () => {
  // Onboarding turned the lead on by itself and moved its form to Settings → Lead → Advanced.
  await page.goto(`${base}/settings/lead`);
  await page.locator("details.k-disclose:has(#lead-config-form)").evaluate(el => { el.open = true; });
  await page.selectOption("#lead-config-form select[name=provider]", w.leadProvider);
  await page.fill("#lead-config-form input[name=model]", w.agentModel);
  await kitSave(page, page.locator("#lead-config-form"), { password: alexPassword });
  await page.goto(`${base}/chat`);
  await page.waitForSelector("[data-workspace-composer] textarea", { timeout: 15_000 });
});

const draftJourney = "Review the Lead’s workflow draft and a run from the same conversation";
const pickerJourney = "Start a workflow from Home without losing an unsent draft";
const sizes = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];
async function workflowShots(name, size) {
  const panel = page.locator("#workflow-review");
  try {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.waitForFunction(scheme => getComputedStyle(document.documentElement).colorScheme === scheme, colorScheme);
      await shot("workflow-" + name + "-" + size.width + "-" + colorScheme);
    }
    const problem = await panel.evaluate(el => {
      const box = el.getBoundingClientRect(), footer = el.querySelector("footer");
      if (innerWidth > 760 && (box.width < 420 || box.width > 480)) return "Wrong desktop width";
      if ([el, ...el.querySelectorAll("[data-workflow-picker], .wf-content")].some(n => n.scrollWidth > n.clientWidth + 1)) return "Sheet overflows";
      if (footer) {
        const action = footer.querySelector(".k-btn-primary")?.getBoundingClientRect();
        if (!action || Math.abs(box.bottom - action.bottom - 16) > 2 || Math.abs(box.right - action.right - 16) > 2
          || innerWidth <= 760 && action.height < 44) return "Action outside the footer";
      }
    });
    if (problem) throw Error(problem);
  } finally { await page.emulateMedia({ colorScheme: null, reducedMotion: null }); }
}
await journey("lead", SCRIPTED, draftJourney, ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const original = page.viewportSize();
  try {
    for (const size of sizes) {
      await page.setViewportSize(size);
      const name = "Review returns " + size.width;
      const propose = async (prompt, args, button, terms) => {
        script({ role: "lead", when: [new RegExp("^" + prompt)], answer: { steps: [
          { text: "", calls: [{ name: "find_tools", arguments: { query: "propose_flow" } }] },
          { text: "", calls: [{ name: "propose_flow", arguments: args }] },
          { text: "Review the steps before continuing.", calls: [] },
        ] } });
        const { reply } = await askLead(prompt);
        await reply.locator("[data-workflow]").click();
        const review = page.locator("[data-workflow-picker]");
        await review.getByText(terms, { exact: false }).first().waitFor();
        if (await review.evaluate(el => el.scrollWidth > el.clientWidth + 1)) throw Error("The review overflows");
        await review.getByText("When you start it", { exact: true }).waitFor();
        if (await review.getByText("First step", { exact: true }).count()) throw Error("Repeated the only step");
        await review.getByText("Waits until someone moves it on", { exact: false }).waitFor();
        await workflowShots(args.operation, size);
        await review.getByText("Then done", { exact: false }).waitFor();
        if (await review.getByRole("listitem").count() !== 1) throw Error("Expected one step");
        const confirm = review.getByRole("button", { name: button, exact: true });
        // Send a stale confirmation through the real server. A fresh review must precede the next attempt.
        await page.route("**/engine/workflows", route => {
          const body = new URLSearchParams(route.request().postData());
          body.set("digest", "stale");
          return route.continue({ postData: body.toString() });
        }, { times: 1 });
        await confirm.click();
        await review.getByRole("button", { name: "Review again" }).click();
        await review.getByText(terms, { exact: false }).first().waitFor();
        await confirm.click();
        await reply.locator('[data-card-state="confirmed"]').waitFor();
        await review.getByText(args.operation === "create" ? "Workflow created." : "Workflow started.", { exact: true }).waitFor();
        await review.getByRole("button", { name: "Done", exact: true }).click();
        await review.waitFor({ state: "hidden" });
      };
      await propose("Draft " + name, { operation: "create", repo: "r1", name, steps: [
        { title: "Check the receipt", kind: "inbox" },
      ] }, "Create workflow", "Check the receipt");
      const saved = rows("SELECT id FROM flow WHERE name = '" + name + "'");
      if (saved.length !== 1) throw Error("Expected one workflow");
      await propose("Start " + name, { operation: "add_card", flow: saved[0].id, title: "Order 52" }, "Start", "Order 52");
      if (rows("SELECT id FROM flow_card WHERE flow = " + saved[0].id + " AND title='Order 52'").length !== 1) throw Error("Expected one run");
    }
  } finally { await page.setViewportSize(original); }
});

await journey("lead", SCRIPTED, "Read a drafted workflow to its end before approving it", [draftJourney], async () => {
  const always = "Written by the Lead. It may include text from outside Toolroll.";
  const { openStore } = await import("../dist/store.js");
  const fixture = openStore(w.db);
  try {
    const now = new Date(), task = "issue-7";
    fixture.createTask({ id: task, title: "Totals are off by a cent" }, now);
    fixture.placeTask(fixture.lookupRef(task).id, repo, {}, now);
    fixture.recordTaskSource(task, { flow: 0, card: 0, entry: 0 }, JSON.stringify({ label: "Issue #7 on acme/shop", verified: "github-import",
      external: { id: "acme/shop#7", url: "https://github.com/acme/shop/issues/7" }, receipt: null }), now);
  } finally { fixture.close(); }
  const caps = { steps: 8, parallel: 1, items: 1, rounds: 1, runs: 8, spendMicrousd: 4_000_000, minutes: 45 };
  const step = (id, title, prompt) => ({ kind: "task", id, title, agent: w.agentProvider, model: w.agentModel, prompt });
  // One tool call holds up to 8 KB, and one page of a review 6 KB: the long draft fits the first and not the second.
  const drafts = {
    short: [step("fix", "Repair the total", "Round each line once, then add the lines.")],
    long: Array.from({ length: 7 }, (_, i) => step("part-" + (i + 1), "Check part " + (i + 1), `Part ${i + 1} starts here. ` + "Compare the saved total with the receipt. ".repeat(19) + `Part ${i + 1} ends here.`)),
  };
  const original = page.viewportSize();
  try {
    for (const size of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) for (const [name, steps] of Object.entries(drafts)) {
      await page.setViewportSize(size);
      const title = `Fix totals ${name} ${size.width}`;
      const prompt = `Draft a dynamic workflow for task issue-7, ${name} ${size.width}.`;
      script({ role: "lead", when: [new RegExp("^Draft a dynamic workflow for task issue-7, " + name + " " + size.width)], answer: { steps: [
        { text: "", calls: [{ name: "orchestrate_workflow", arguments: { repo: "r1", title, goal: "Make every total match its receipt.", reason: "Totals are rounded in one place.", draft: { preset: "bug-fix", caps, steps } } }] },
        { text: "Review the steps before continuing.", calls: [] },
      ] } });
      const { reply } = await askLead(prompt);
      // On the card, before anything is opened.
      const issue = "From “Issue #7 on acme/shop”";
      await reply.getByText(always, { exact: true }).waitFor();
      await reply.getByText(issue, { exact: false }).waitFor();
      await shot(`workflow-draft-${name}-card-${size.width}`);
      const requests = [];
      const seen = request => { if (request.url().endsWith("/engine/workflows")) requests.push(request); };
      page.on("request", seen);
      await reply.locator("[data-workflow]").click();
      const review = page.locator("[data-workflow-picker]");
      const approve = review.getByRole("button", { name: "Approve", exact: true });
      await approve.waitFor();
      page.off("request", seen);
      if (name === "long" ? requests.length < 2 : requests.length !== 1) throw Error(`The ${name} draft came in ${requests.length} pages`);
      if (!await approve.isEnabled()) throw Error("Approve is off");
      if (await review.getByText("Demo only").count()) throw Error("A real draft says Demo only");
      const terms = await review.locator(".wf-terms").innerText();
      for (const one of steps) if (!terms.includes(one.prompt.replace(/ $/, ""))) throw Error(`“${one.title}” is cut short`);
      for (const words of [always, issue]) {
        const line = review.locator("[data-outside]").filter({ hasText: words });
        await line.waitFor();
        if (await line.evaluate(el => el.closest("details") !== null)) throw Error("Who wrote it is behind a fold");
      }
      if (await review.evaluate(el => [el, ...el.querySelectorAll("*")].some(one => one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).display !== "inline"))) throw Error("The review overflows");
      await workflowShots("draft-" + name, size);
      await review.getByText("Ask you to accept the result.", { exact: true }).scrollIntoViewIfNeeded();
      await workflowShots("draft-" + name + "-end", size);
      await approve.click();
      await reply.locator('[data-card-state="confirmed"]').waitFor();
      await review.getByRole("button", { name: "Done", exact: true }).click();
      await review.waitFor({ state: "hidden" });
      if (rows("SELECT id FROM flow WHERE name = '" + title + "'").length !== 1) throw Error("Expected one workflow");
    }
  } finally { await page.setViewportSize(original); }
});

await journey("lead", SCRIPTED, pickerJourney, [draftJourney], async () => {
  // An empty workspace opens Chat instead of Home.
  const { openStore } = await import("../dist/store.js");
  const fixture = openStore(w.db);
  try {
    const now = new Date(), task = "return-window";
    fixture.createTask({ id: task, title: "Check the return window" }, now);
    fixture.placeTask(fixture.lookupRef(task).id, repo, {}, now);
  } finally { fixture.close(); }
  const original = page.viewportSize();
  try {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.goto(base + "/");
      const composer = page.locator(".so-home-ask");
      const draft = "Check the return address before replying.";
      await composer.locator("textarea").fill(draft);
      await composer.getByRole("button", { name: "Workflow", exact: true }).click();
      const sheet = page.locator("[data-workflow-picker]");
      const search = sheet.getByRole("searchbox");
      await search.fill("No matching example");
      await sheet.getByText("No matching workflows.").waitFor();
      await workflowShots("empty", size);
      await sheet.getByRole("button", { name: "Clear search" }).click();
      await sheet.getByText("Templates", { exact: true }).waitFor();
      await workflowShots("catalog", size);
      await search.fill("Review returns " + size.width);
      await workflowShots("list", size);
      const item = sheet.getByRole("button", { name: /Review returns/ });
      if ((await item.boundingBox()).height < 52 || await sheet.getByText("Details", { exact: true }).count()) throw Error("Expected one full row");
      await item.click();
      const long = "Please review order 52 and confirm the delivery date. ".repeat(5);
      await sheet.locator("textarea").first().fill(long);
      const button = sheet.getByRole("button", { name: "Review", exact: true });
      const width = (await button.boundingBox()).width;
      const pending = Promise.withResolvers();
      await page.route("**/engine/workflows", async route => {
        await pending.promise;
        await route.continue();
      }, { times: 1 });
      try {
        await button.click();
        await sheet.locator('button[aria-busy="true"]').waitFor();
        // A pressed button shrinks for a moment. Its size is compared once that has ended, however slow the computer.
        await button.evaluate(el => Promise.allSettled(el.getAnimations().map(one => one.finished)));
        if ((await button.boundingBox()).width !== width || await sheet.getByText("Loading…").count()) throw Error("Review moved while waiting");
        await workflowShots("busy", size);
      } finally { pending.resolve(); }
      await sheet.getByText("Keep the title under 200 characters. Put the rest in Details.").waitFor();
      await sheet.locator('textarea[aria-invalid="true"]:focus').waitFor();
      if (await sheet.locator("textarea").first().inputValue() !== long) throw Error("The answer was lost");
      await workflowShots("error", size);
      await sheet.locator("textarea").first().fill("Order " + size.width);
      await sheet.locator("textarea").last().fill("Check the original delivery date and the return window. ".repeat(10) + "\nKeep the receipt.");
      await sheet.getByRole("button", { name: "Review" }).click();
      await sheet.getByText(/Keep the receipt/).waitFor();
      await sheet.getByText("Your request", { exact: true }).waitFor();
      await sheet.getByText("Details", { exact: true }).waitFor();
      await workflowShots("review", size);
      await sheet.getByRole("button", { name: "Start", exact: true }).waitFor();
      const fontSize = await page.evaluate(() => {
        const style = document.documentElement.style, previous = style.fontSize;
        style.fontSize = "150%";
        return previous;
      });
      try {
        await sheet.getByRole("listitem").last().scrollIntoViewIfNeeded();
        await workflowShots("large", size);
      } finally { await page.evaluate(previous => { document.documentElement.style.fontSize = previous; }, fontSize); }
      await sheet.getByRole("button", { name: "Start", exact: true }).click();
      await sheet.getByText("Workflow started.").waitFor();
      await page.keyboard.press("Escape");
      await sheet.waitFor({ state: "hidden" });
      if (await composer.locator("textarea").inputValue() !== draft) throw Error("The composer changed");
      // A template opens on its steps, not on a question about its name.
      await composer.getByRole("button", { name: "Workflow", exact: true }).click();
      await sheet.getByRole("button", { name: /^Coding workflow/ }).click();
      const editor = page.locator("[data-workflow-editor]");
      const build = editor.locator('[data-edit-step="build"]');
      await build.waitFor();
      await build.press("Delete");
      await build.waitFor({ state: "detached" });
      await editor.locator('[data-edit-step="review"]').click({ position: { x: 8, y: 8 } });
      await editor.locator("[data-flow-zone-panel]").waitFor();
      await editor.getByRole("button", { name: "Undo", exact: true }).click();
      if (!await build.evaluate(el => el === document.activeElement)) throw Error("Undo lost the restored template step");
      await editor.getByLabel("Workflow name").fill("Fix returns " + size.width);
      await shot("workflow-template-" + size.width);
      await editor.getByRole("button", { name: "Create workflow", exact: true }).click();
      await page.waitForURL(/\/flows\/\d+$/);
      if (rows("SELECT id FROM flow WHERE name = 'Fix returns " + size.width + "'").length !== 1) throw Error("Expected one workflow from the template");
      await page.goto(base + "/");
      if (await composer.locator("textarea").inputValue() !== draft) throw Error("Opening a template lost the draft");
    }
  } finally { await page.setViewportSize(original); }
});

let flowId = null;
await journey("build", REAL_MODEL, "The lead saves a script from plain words (real coding agent turn)", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { reply, text } = await askLead("Make a project script called unit-tests that runs npm test, for up to 5 minutes.");
  await shot("lead-script-card");
  await confirmCard(reply, "unit-tests");
  const saved = rows("SELECT name, body, timeout_minutes FROM flow_script WHERE state = 'active'");
  if (!saved.some(one => one.name === "unit-tests" && /npm test/.test(one.body))) throw new Error(`no unit-tests script running npm test was saved: ${JSON.stringify(saved)}; the lead said: ${text.slice(0, 300)}`);
  return { saved };
});

await journey("build", REAL_MODEL, "The lead draws a flow from plain words (real coding agent turn)", ["The lead saves a script from plain words (real coding agent turn)"], async () => {
  const { reply, text } = await askLead("Make a flow called Bug fixes in this project: new requests wait in an inbox, then an agent builds the fix, then it runs the unit-tests script, then I review it and decide. If the script fails, send the card back to the build.");
  await shot("lead-flow-card");
  const { href } = await confirmCard(reply, "Bug fixes");
  const id = Number(/\/flows\/(\d+)/.exec(href ?? "")?.[1] ?? rows("SELECT id FROM flow ORDER BY id DESC LIMIT 1")[0]?.id);
  if (!id) throw new Error(`no flow was created; the lead said: ${text.slice(0, 300)}`);
  flowId = id;
  const view = await flowView(id);
  const kinds = view.stages.map(one => one.kind);
  const build = view.stages.find(one => one.kind === "task"), script = view.stages.find(one => one.kind === "check"), review = view.stages.find(one => one.kind === "approval");
  const problems = [];
  if (!kinds.includes("inbox")) problems.push("no holding zone");
  if (build === undefined) problems.push("no build zone");
  if (script?.script !== "unit-tests") problems.push(`the script zone runs ${script?.script ?? "nothing"}`);
  if (review === undefined) problems.push("no review zone");
  if (script !== undefined && build !== undefined && script.onFail !== build.id) problems.push(`a failed script goes to ${script.onFail ?? "nowhere"}, not the build`);
  if (problems.length > 0) throw new Error(`${problems.join("; ")}: ${JSON.stringify(view.stages.map(one => [one.title, one.kind, one.next, one.onFail, one.script]))}`);
  return { zones: view.stages.map(one => `${one.title} (${one.kind})`) };
});

await journey("lead", REAL_MODEL, "The lead draws a sorting flow from plain words (real coding agent turn)", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { reply, text } = await askLead("Make a flow called Ticket sorter in this project: Jev sorts each new ticket into billing, technical or account questions, each going to its own team's zone, and anything it isn't sure about waits in a zone called Sort by hand. Also note how urgent each ticket is.");
  await shot("lead-sort-card");
  const { href } = await confirmCard(reply, "Ticket sorter");
  const id = Number(/\/flows\/(\d+)/.exec(href ?? "")?.[1] ?? rows("SELECT id FROM flow WHERE name = 'Ticket sorter' ORDER BY id DESC LIMIT 1")[0]?.id);
  if (!id) throw new Error(`no flow was created; the lead said: ${text.slice(0, 300)}`);
  const view = await flowView(id);
  const sort = view.stages.find(one => one.kind === "sort");
  const problems = [];
  if (sort === undefined) problems.push("there's no sort step");
  else {
    if (view.start !== sort.id) problems.push(`new cards start in ${view.start}, not the sort`);
    const targets = new Set(sort.sort.answers.map(one => one.to));
    if (sort.sort.answers.length < 3 || targets.size < 3) problems.push(`it has ${sort.sort.answers.length} answers going to ${targets.size} zones`);
    if (!/by hand/i.test(view.stages.find(one => one.id === sort.onFail)?.title ?? "")) problems.push(`not-sure cards go to ${sort.onFail}`);
    if (!sort.sort.notes.some(one => one.kind === "score" && /urgen/i.test(one.question))) problems.push("it doesn't note urgency");
  }
  if (problems.length > 0) throw new Error(`${problems.join("; ")}: ${JSON.stringify(view.stages.map(one => [one.title, one.kind, one.sort?.answers.map(a => `${a.answer}→${a.to}`), one.onFail]))}`);
  return { answers: sort.sort.answers.map(one => `${one.answer} → ${view.stages.find(z => z.id === one.to)?.title}`), notSure: sort.onFail, sureAt: sort.sort.sureAt };
});

await journey("steps", REAL_MODEL, "Jev sorts real cards through OpenRouter (Exception routing template)", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { namedPath } = await import(new URL("../dist/names.js", import.meta.url).href);
  // Inside the agents' fence (a flow's check zone) the saved key is out of reach, as it is for the worker there.
  try { accessSync(join(namedPath(homedir(), ["keys"], { dot: true }), "openrouter"), constants.R_OK); } catch (error) {
    throw new Skip(error.code === "EPERM" ? "the OpenRouter key saved in Settings → AI providers is out of reach inside the agents' fence" : "needs an OpenRouter key saved in Settings → AI providers");
  }
  // Flows → New → a template's page: name it, then create what it previews.
  await page.goto(`${base}/flows/new/exception-routing`);
  await page.fill('form[data-gallery-use] input[name="name"]', "Support desk");
  const id = await createGalleryFlow(page);
  await page.waitForSelector("[data-zone]");
  const tickets = [
    { title: "Please cancel order #4471", details: "I ordered the wrong size by mistake. Can you cancel it before it ships? Thanks, Priya", expect: ["orders"] },
    { title: "Charged twice for invoice INV-2291", details: "My card was charged twice for the same invoice this morning. I need the duplicate refunded before payroll on Friday.", expect: ["billing"] },
    { title: "Parcel arrived crushed", details: "The box was crushed in transit and two of the glasses inside are broken.", expect: ["delivery"] },
    { title: "Do you have a dark mode?", details: "Just wondering whether the app has a dark mode.", expect: ["by-hand"] },
  ];
  for (const ticket of tickets) {
    await page.click('button:has-text("New run")');
    await page.fill('input[aria-label="Title"]', ticket.title);
    await page.fill('textarea[aria-label="Details"]', ticket.details);
    await page.click('button:has-text("Start run")');
    await until(`“${ticket.title}” on the canvas`, async () => (await flowView(id)).cards.some(one => one.title === ticket.title), { timeoutMs: 15_000, everyMs: 500 });
  }
  const sorted = await until("every card to be sorted", async () => { const cards = (await flowView(id)).cards; return cards.length === tickets.length && cards.every(one => one.stage !== "sort") ? cards : null; }, { timeoutMs: 90_000, everyMs: 2000 });
  const wrong = tickets.flatMap(ticket => { const card = sorted.find(one => one.title === ticket.title); return ticket.expect.includes(card.stage) ? [] : [`${ticket.title} → ${card.stage} (${card.sorted?.chip ?? "no decision"})`]; });
  if (wrong.length > 0) throw new Error(`sorted to the wrong zone: ${wrong.join("; ")}`);
  const runs = rows(`SELECT r.card, r.state, r.decision_json FROM flow_step_run r JOIN flow_card c ON c.id = r.card WHERE c.flow = ${id} AND r.kind = 'sort'`);
  const decisions = runs.map(one => JSON.parse(one.decision_json ?? "null"));
  if (runs.length !== tickets.length || decisions.some(one => one === null)) throw new Error(`not every card kept its decision: ${JSON.stringify(runs.map(one => [one.card, one.state]))}`);
  const invoice = decisions.find(one => one.answer === "Invoice problem");
  if (invoice?.notes.find(one => one.id === "refund")?.answer !== "yes") throw new Error(`the invoice card's refund note says ${JSON.stringify(invoice?.notes)}`);
  // What a person sees: the chip on the card, and the Sorting section of Insights.
  await page.reload(); await page.waitForSelector("[data-zone]");
  const chip = await page.locator(`[data-card="${sorted.find(one => one.title.startsWith("Charged twice")).id}"] [data-sort-chip]`).innerText();
  if (!/Invoice problem/.test(chip)) throw new Error(`the card's chip says ${chip}`);
  await shot("sort-canvas");
  await page.click('.k-seg[aria-label="View"] button:has-text("Runs")'); // Insights live under the flow's Runs view
  const summary = await page.locator('[data-insights-sort="sort"]').innerText({ timeout: 15_000 });
  if (!/4 sorted/.test(summary)) throw new Error(`Insights says: ${summary}`);
  await shot("sort-insights");
  return { zones: sorted.map(one => `${one.title} → ${one.stage} (${one.sorted?.chip})`), ms: decisions.map(one => one.ms), costUsd: decisions.reduce((sum, one) => sum + (one.cost ?? 0), 0) };
});

await journey("steps", SCRIPTED, "A Draft step writes a reply with Claude, and the owner edits and approves it", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  script({ role: "draft", when: [/Refund for order 42\?/], answer: { text: "Hi Priya, sorry about the double charge on order 42. We've refunded the extra charge to your card; it takes up to 5 days to show. Thanks for your patience!" } });
  // Flows → New → a template's page: name it, then create what it previews.
  await page.goto(`${base}/flows/new/blank`);
  const csrf = await page.locator('input[name="csrf"]').first().inputValue();
  await page.fill('form[data-gallery-use] input[name="name"]', "Replies");
  const id = await createGalleryFlow(page);
  const view = await flowView(id);
  if (view.flow.owner !== "alex") throw new Error(`the flow's owner is ${view.flow.owner}, not whoever made it`);
  const zone = (x, color) => ({ x, y: 0, w: 260, h: 300, color });
  const base0 = { instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null };
  const drawing = { version: 1, start: "inbox", stages: [
    { ...view.stages.find(one => one.id === "inbox"), next: "reply" },
    { ...base0, id: "reply", title: "Write the reply", kind: "draft", zone: zone(300, "violet"), instructions: "Write a short, friendly reply to the customer. Confirm the refund and say it takes up to 5 days.", next: "check", onFail: null },
    { ...base0, id: "check", title: "Check the reply", kind: "approval", toOwner: true, zone: zone(600, "amber"), next: "post", onFail: "reply" },
    { ...base0, id: "post", title: "Post it", kind: "notify", zone: zone(900, "green"), message: "{{stage.reply}}", next: "done", onFail: null },
    { ...view.stages.find(one => one.id === "done"), zone: zone(1200, "green") },
  ] };
  const saved = await page.request.post(`${base}/flows/${id}/save`, { form: { csrf, name: "Replies", owner: "alex", revision: String(view.flow.revision), definition: JSON.stringify(drawing) }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
  if (!saved.ok()) throw new Error(`the drawing wasn't saved: ${await saved.text()}`);
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.click('button:has-text("New run")');
  await page.fill('input[aria-label="Title"]', "Refund for order 42?");
  await page.fill('textarea[aria-label="Details"]', "Hi, I was charged twice for order 42 yesterday. Can I get one of the charges refunded? Thanks, Priya");
  await page.click('button:has-text("Start run")');
  const card = await until("the card", async () => (await flowView(id)).cards.find(one => one.title === "Refund for order 42?"));
  await page.locator(`[data-card="${card.id}"]`).click();
  await page.selectOption("#flow-move", "reply");
  // Claude writes it (the lead's sign-in, no tools); the card waits for the owner with the draft.
  const waiting = await until("Claude's draft", async () => { const one = (await flowView(id)).cards.find(c => c.id === card.id); return one?.stage === "check" && one.draft !== null ? one : null; }, { timeoutMs: 240_000, everyMs: 3000 });
  const draft = waiting.draft.text;
  if (draft.length < 40 || !/refund/i.test(draft)) throw new Error(`the draft doesn't read like a refund reply: ${draft.slice(0, 300)}`);
  const decision = rows(`SELECT recipient, body FROM notification WHERE kind = 'flow-decision' ORDER BY id DESC LIMIT 1`)[0];
  if (decision?.recipient !== "alex" || !decision.body.includes(draft.slice(0, 60))) throw new Error(`the decision didn't go to the owner with the draft: ${JSON.stringify(decision)}`);
  // The owner edits it in the card's panel and approves: their version is what gets posted.
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.locator(`[data-card="${card.id}"]`).click();
  const box = page.locator("[data-flow-draft-edit]");
  await box.waitFor();
  if ((await box.inputValue()).trim() !== draft.trim()) throw new Error("the panel doesn't show Claude's draft to edit");
  const edited = `${draft.trim()}\n\n— Alex`;
  await box.fill(edited);
  await shot("draft-review");
  await page.click('[data-flow-card-panel] button:has-text("Approve")');
  await until("the card to be done", async () => (await flowView(id)).cards.find(one => one.id === card.id)?.state === "done");
  const posted = rows(`SELECT body FROM notification WHERE kind = 'flow-message' ORDER BY id DESC LIMIT 1`)[0]?.body ?? "";
  if (!posted.startsWith(edited)) throw new Error(`what was posted isn't the owner's version: ${posted.slice(0, 200)}`);
  const run = rows(`SELECT kind, state, result, duration_ms FROM flow_step_run WHERE card = ${card.id} AND kind = 'draft'`)[0];
  // Replace the last message from a phone, keeping the earlier step, its settings and its links.
  const original = page.viewportSize();
  const editor = page.locator("[data-workflow-editor]");
  const edit = async () => {
    await page.locator("[data-flow-menu]:visible").first().click();
    await page.locator(".k-menu").getByRole("button", { name: "Edit workflow" }).click();
  };
  const action = name => editor.getByRole("button", { name, exact: true }).click();
  const step = key => editor.locator(`[data-edit-step="${key}"]`);
  // On the block itself: its words open their own setting.
  const press = key => step(key).click({ position: { x: 8, y: 8 } });
  const instructions = editor.getByLabel("What Claude should write");
  const checkFit = async () => {
    const problem = await editor.evaluate(el => {
      if (el.scrollWidth > innerWidth || el.getBoundingClientRect().height < innerHeight - 1) return "The editor does not fit";
      for (const field of el.querySelectorAll("input, select, textarea, button")) {
        const box = field.getBoundingClientRect();
        if (!box.width) continue;
        if (box.right > innerWidth + 1 || box.left < -1) return "Off-screen control";
        if (field.matches("input, select, textarea") && parseFloat(getComputedStyle(field).fontSize) < 16) return "Small field";
        if (!field.matches("[type=checkbox]") && box.height < 44) return "Small tap target";
      }
    });
    if (problem) throw Error(problem);
  };
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + "/flows/" + id);
    await edit();
    await press("reply");
    await instructions.fill("");
    await action("Done");
    await action("Save workflow");
    await editor.getByRole("alert").waitFor();
    await instructions.waitFor();
    if (await instructions.inputValue()) throw Error("A failed save replaced the draft");
    await checkFit();
    await shot("workflow-step-error-phone");
    const words = "Confirm the refund and tell the customer when to expect it. Preserve the original order number.";
    await instructions.fill(words + "\n" + "Use the date on the receipt. ".repeat(80));
    await checkFit();
    await instructions.fill(words);
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.waitForFunction(scheme => getComputedStyle(document.documentElement).colorScheme === scheme, colorScheme);
      await shot("workflow-step-phone-" + colorScheme);
    }
    await action("Done");
    await press("post");
    await action("Add step");
    // The library: groups, a search, and what a kind still needs. Done is the end, so it isn't offered.
    const option = kind => page.locator(`[data-step-library] [data-step-kind="${kind}"]`);
    // Focus goes into it, and Escape gives it back to the button that opened it.
    const focused = (what, wanted) => until(what, () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim()).then(name => name === wanted));
    await focused("focus to reach the step library", "Search steps");
    await page.keyboard.press("Escape");
    await focused("focus to return to Add step", "Add step");
    await page.keyboard.press("Enter");
    await option("email").getByText("Connect email in Settings first.").waitFor();
    if (await option("done").count()) throw Error("Done was offered as a step");
    if (await editor.evaluate(el => el.scrollWidth > innerWidth || [...el.querySelectorAll("[role=option]")].some(row => row.getBoundingClientRect().height < 44))) throw Error("The step library doesn't fit");
    await shot("workflow-library-phone");
    await editor.getByLabel("Search steps").fill("send the");
    await option("send").click();
    await focused("focus to reach the new step", "Edit step");
    await editor.getByLabel("Step name").fill("Send the summary");
    await editor.getByRole("button", { name: "What happens here: Send the result" }).click();
    await focused("focus to reach the step library", "Search steps");
    await option("send").click();
    await focused("focus to return to the kind", "What happens here: Send the result");
    await action("Done");
    await press("post");
    await action("Delete step");
    await press("send-the-result");
    await action("Move up");
    await press("send-the-result");
    await action("Move down");
    await checkFit();
    await shot("workflow-edit-phone");
    await action("Save workflow");
    await editor.waitFor({ state: "detached" });
    await page.reload();
    await edit();
    await editor.locator('[data-block="send-the-result"]').getByText("Send the summary").waitFor();
    if (await step("post").count()) throw Error("The deleted step came back");
    await press("reply");
    if (await instructions.inputValue() !== words) throw Error("The new instructions were lost");
    await action("Done");
    await action("Discard");
    const editedSteps = (await flowView(id)).stages;
    if (editedSteps.find(s => s.id === "check")?.next !== "send-the-result" || editedSteps.find(s => s.id === "send-the-result")?.next !== "done"
      || editedSteps.find(s => s.id === "reply")?.zone.x !== 300) throw Error("Editing lost a link or moved the drawing");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-zone="reply"]').waitFor();
    await edit();
    await page.getByRole("button", { name: "Drawing", exact: true }).click();
    await page.locator('[data-zone="send-the-result"]').click({ position: { x: 24, y: 14 } });
    await page.locator('[data-flow-zone-panel="send-the-result"]').waitFor();
    await shot("workflow-step-desktop");
    // A popover at a desk, worked from the keyboard: the new step goes after the selected one, linked, with its settings open.
    await page.getByRole("button", { name: "Add step", exact: true }).click();
    await page.locator("#step-library").getByLabel("Search steps").waitFor();
    await shot("workflow-library-desktop");
    await page.keyboard.type("agent");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.locator('[data-flow-zone-panel="look-something-up"]').waitFor();
    await focused("focus to return to Add step", "Add step");
    await page.getByRole("button", { name: "What happens here: Look something up" }).click();
    await option("sort").click();
    await page.getByLabel(/^Where Yes goes$/).waitFor();
    if (await page.getByLabel(/^Where Yes goes$/).inputValue() !== "done") throw Error("A new sort lost the way on");
    await page.getByRole("button", { name: "Delete step" }).click();
    await page.getByRole("button", { name: "Fit" }).click();
    await page.locator('[data-zone="send-the-result"]').click({ position: { x: 24, y: 14 } });
    // A step nothing leads to is named, until something does.
    const lost = page.getByText("Nothing leads to Send the summary.");
    await page.locator('[data-zone="check"]').click({ position: { x: 24, y: 14 } });
    await page.getByLabel("Then", { exact: true }).selectOption("done");
    await lost.waitFor();
    await shot("workflow-unreached-desktop");
    await page.getByLabel("Then", { exact: true }).selectOption("send-the-result");
    await lost.waitFor({ state: "detached" });
    await page.locator('[data-zone="send-the-result"]').click({ position: { x: 24, y: 14 } });
    await page.getByRole("button", { name: "Delete step" }).click();
    // What is typed while a save is on its way is kept, and saved next.
    let arrived, release;
    const saving = new Promise(done => { arrived = done; }), held = new Promise(done => { release = done; });
    await page.route("**/flows/*/save", async route => { arrived(); await held; await route.continue(); }, { times: 1 });
    await page.getByRole("button", { name: "Save workflow" }).click();
    await saving;
    await page.getByLabel("Workflow name").fill("Replies, checked");
    release();
    await page.getByText("Changes made since then aren’t saved yet.").waitFor();
    if (await page.getByLabel("Workflow name").inputValue() !== "Replies, checked") throw Error("Typing during a save was lost");
    await page.getByRole("button", { name: "Save workflow" }).click();
    await page.getByLabel("Workflow name").waitFor({ state: "detached" });
    await until("the newer name to be saved too", async () => (await flowView(id)).flow.name === "Replies, checked");
    // Someone else saves right after this save commits, so its reply already shows theirs. What was typed since can't replace it.
    await edit();
    let answered;
    const replying = new Promise(done => { answered = done; });
    await page.route("**/flows/*/save", async route => {
      const response = await route.fetch(), reply = await response.json(), { flow, start, stages } = reply.view;
      const theirs = await page.request.post(`${base}/flows/${id}/save`, { form: { csrf, name: "Theirs", owner: flow.owner, revision: String(flow.revision), definition: JSON.stringify({ version: 1, start, stages }) },
        headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
      if (!theirs.ok()) throw Error("The other save didn't go through");
      await page.getByLabel("Workflow name").fill("Mine, later");
      await route.fulfill({ response, json: { ...reply, view: (await theirs.json()).view } });
      answered();
    }, { times: 1 });
    await page.getByLabel("Workflow name").fill("Mine");
    await page.getByRole("button", { name: "Save workflow" }).click();
    await replying;
    await page.getByText("Changes made since then aren’t saved yet.").waitFor();
    await page.getByRole("button", { name: "Save workflow" }).click();
    await page.getByText("Someone else changed this workflow, so it isn’t saved yet. Their changes and yours are both here now. You both changed “the name”, and yours is kept.").waitFor();
    if ((await flowView(id)).flow.name !== "Theirs") throw Error("A later save replaced someone else's");
    if (await page.getByLabel("Workflow name").inputValue() !== "Mine, later") throw Error("A refused save lost what was typed");
    await until("deleting on desktop to relink the preceding step", async () => (await flowView(id)).stages.find(s => s.id === "check")?.next === "done");
  } finally {
    await page.emulateMedia({ colorScheme: null, reducedMotion: null });
    await page.setViewportSize(original);
  }
  return { draft: draft.slice(0, 200), seconds: Math.round(run.duration_ms / 100) / 10, result: run.result };
});

await journey("lead", REAL_MODEL, "The lead drafts a reply-and-approve flow from plain words (real coding agent turn)", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  // This journey draws the existing Claude Draft step; the lead itself still uses the selected real provider.
  // Asking for a Codex draft instead requests a different capability and can correctly produce a Research step.
  let { reply, text } = await askLead("Make a flow called Customer replies in this project: Claude drafts a reply to each new question, I approve or edit it in my chat app, then it's posted to the team chat.");
  // An earlier check made a similar "Replies" flow, and the lead may fairly ask whether to reuse it, or hold back for a
  // missing chat app: whenever no card was drafted, it is asked once more, the way a person would.
  const drafted = await reply.locator('[data-view="chat-card"][data-card-state="pending"]').filter({ hasText: "Customer replies" }).first().waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (!drafted) {
    ({ reply, text } = await askLead("A separate new flow, please: draft Customer replies now, even though the chat apps aren't set up yet."));
  }
  const { href } = await confirmCard(reply, "Customer replies");
  const id = Number(/\/flows\/(\d+)/.exec(href ?? "")?.[1] ?? rows("SELECT id FROM flow WHERE name = 'Customer replies' ORDER BY id DESC LIMIT 1")[0]?.id);
  if (!id) throw new Error(`no flow was created; the lead said: ${text.slice(0, 300)}`);
  const view = await flowView(id);
  const draft = view.stages.find(one => one.kind === "draft");
  const decide = draft === undefined ? undefined : view.stages.find(one => one.id === draft.next);
  const sends = decide === undefined ? undefined : view.stages.find(one => one.id === decide.next);
  const problems = [];
  if (draft === undefined) problems.push("there's no draft step");
  if (decide?.kind !== "approval" || !(decide.toOwner === true || decide.approver === "alex")) problems.push(`after the draft comes ${decide?.kind ?? "nothing"}${decide?.kind === "approval" ? " decided by someone other than the person who asked" : ""}`);
  if (sends === undefined || !/\{\{\s*stage\.[a-z0-9-]+\s*\}\}/.test(sends.message ?? "")) problems.push(`the step after the decision doesn't send the draft: ${JSON.stringify(sends?.message)}`);
  if (problems.length > 0) throw new Error(`${problems.join("; ")}: ${JSON.stringify(view.stages.map(one => [one.title, one.kind, one.next, one.toOwner ?? one.approver, one.message]))}`);
  return { steps: view.stages.map(one => `${one.title} (${one.kind})`) };
});

/** One step of a drawing, and a workflow saved with these steps. `post` acts on it the way the page does. */
const at = (key, title, kind, x, y, next, more = {}) => ({ id: key, title, kind, zone: { x, y, w: 260, h: 220, color: "slate" }, instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null, next, onFail: null, ...more });
const drawn = async (name, stages) => {
  await page.goto(`${base}/flows/new/blank`);
  const csrf = await page.locator('input[name="csrf"]').first().inputValue();
  await page.fill('form[data-gallery-use] input[name="name"]', name);
  const id = await createGalleryFlow(page);
  const post = async (path, form) => { const answer = await page.request.post(`${base}/flows/${id}/${path}`, { form: { csrf, ...form }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) }); if (!answer.ok()) throw Error(`${path}: ${await answer.text()}`); };
  const save = async steps => post("save", { name, owner: "alex", revision: String((await flowView(id)).flow.revision), definition: JSON.stringify({ version: 1, start: steps[0].id, stages: steps }) });
  await save(stages);
  return { id, post, save };
};

await journey("steps", SCRIPTED, "Weekly upkeep is made from its page with any package manager it lists, and its options can be read, at a desk and on a phone", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const made = [];
  for (const [size, where] of [[{ width: 1280, height: 800 }, "desktop"], [{ width: 390, height: 844 }, "phone"]]) {
    await page.setViewportSize(size);
    await page.goto(`${base}/flows/new/weekly-upkeep`);
    const menu = page.locator('form[data-gallery-use] select[name="outdated"]');
    const managers = await menu.locator("option").evaluateAll(all => all.map(one => one.value));
    for (const manager of where === "desktop" ? managers : managers.slice(-1)) {
      await page.goto(`${base}/flows/new/weekly-upkeep`);
      await menu.selectOption(manager);
      // The answers changed, so they are previewed before they are created.
      await page.locator('form[data-gallery-use] button[value="preview"]:visible').first().click();
      await page.locator('form[data-gallery-use]', { hasText: `Checks for outdated ${manager} packages` }).waitFor({ timeout: 10_000 });
      await page.locator('button[value="create"]:visible').first().click();
      await page.waitForURL(/\/flows\/\d+/, { timeout: 15_000 });
      made.push(`${where} ${manager}`);
    }
    await page.getByText("Options · 4", { exact: true }).click();
    const lines = await page.locator("[data-flow-options] li").allInnerTexts();
    if (lines.length !== 4 || !lines.some(one => one.includes("Security audit"))) throw new Error(`the options said: ${lines.join(" | ")}`);
    await shot(`weekly-upkeep-options-${where}`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  return { made };
});

await journey("steps", SCRIPTED, "A workflow is edited as blocks: words changed in place, blocks added, moved and deleted, what goes wrong said before it is saved, and two people's changes both kept, at a desk and on a phone", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const stages = [at("write", "Write a reply", "draft", 0, 0, "ask", { instructions: "Write a short reply about {{card.title}}." }),
    at("ask", "Good to send?", "approval", 300, 0, "kind", { toOwner: true, onFail: "write" }),
    at("kind", "Which kind?", "choose", 600, 0, null, { options: [{ label: "Refund", to: "tell" }, { label: "Exchange", to: "swap" }] }),
    at("tell", "Tell the shop team", "notify", 900, 0, "done", { message: "Refund: {{stage.write}}" }), at("swap", "Send a new one", "notify", 900, 280, null, { message: "Swap it" }), at("done", "Done", "done", 1200, 0, null)];
  const { id, save, post } = await drawn("Late orders", stages);
  const follower = await drawn("Refund desk", [at("in", "In", "inbox", 0, 0, null)]);
  await follower.post("triggers", { trigger: JSON.stringify({ kind: "flow", flow: id, when: "ask", zone: null }) });
  const original = page.viewportSize(), button = name => page.getByRole("button", { name, exact: true });
  const block = key => page.locator(`[data-edit-step="${key}"]`), word = (key, path) => page.locator(`[data-block="${key}"] [data-word="${path}"]`);
  /** On the block itself, beside its words. */
  const press = key => block(key).click({ position: { x: 8, y: 8 } });
  const saved = async () => (await flowView(id)).stages, order = () => page.locator("[data-edit-step]").evaluateAll(all => all.map(one => one.dataset.editStep).join());
  const wants = async (what, read, wanted) => { let got; await until(what, async () => (got = await read()) === wanted, { timeoutMs: 5_000, everyMs: 50, seen: () => got }); };
  /** Both color schemes, and nothing wider than the screen. */
  const pictures = async name => {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      const wide = await page.evaluate(() => [document.documentElement, document.querySelector("[data-blocks]")].some(one => one && one.scrollWidth > one.clientWidth + 1));
      if (wide) throw Error(`${name} is wider than the screen`);
      await shot(`blocks-${name}-${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: null });
  };
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/flows/${id}?edit=1`);
    await block("write").waitFor();
    if (await order() !== "write,ask,kind,tell,done,swap") throw Error("The blocks read " + await order());
    if (!/^Good to send\?|the owner/.test(await block("ask").getAttribute("aria-label"))) throw Error("A block doesn't say what it does");
    const [refund, exchange] = await Promise.all(["Refund", "Exchange"].map(name => page.getByRole("region", { name, exact: true }).boundingBox()));
    if (Math.abs(refund.y - exchange.y) > 1 || refund.x + refund.width > exchange.x) throw Error("The branches aren't side by side");
    await pictures("desktop");
    // A word is changed where it stands, with what an earlier block made put in from a list.
    await word("swap", "message").click();
    await page.getByRole("textbox", { name: "Message" }).fill("Send a new one: ");
    await page.getByLabel("Insert").selectOption({ label: "the draft from Write a reply" });
    await page.getByText("Reads “Send a new one: the draft from Write a reply”").waitFor();
    await pictures("word-desktop");
    await page.keyboard.press("Escape");
    await wants("the sentence to change", () => word("swap", "message").textContent(), "Send a new one: the draft from Write a reply");
    // Added where it is pressed. Finish is only offered where nothing follows.
    await page.locator('[data-add-step="swap/next"]').click();
    await page.getByLabel("Search steps").fill("wait");
    await page.keyboard.press("Enter");
    await block("wait").waitFor();
    // Moved from the keyboard, focus goes along.
    await block("wait").focus();
    await page.keyboard.press("Alt+ArrowUp");
    await wants("the block to move up", order, "write,ask,kind,tell,done,wait,swap");
    if (await page.evaluate(() => document.activeElement?.dataset.editStep) !== "wait") throw Error("Moving a block lost focus");
    await page.keyboard.press("ArrowDown");
    if (await page.evaluate(() => document.activeElement?.dataset.editStep) !== "swap") throw Error("The arrow keys don't go through the blocks");
    // Dragged to another place, and back.
    await page.locator('[data-block="wait"]').dragTo(page.locator('[data-block="tell"]'), { sourcePosition: { x: 8, y: 8 } });
    await wants("the block to land", order, "write,ask,kind,tell,wait,done,swap");
    await page.locator('[data-block="wait"]').dragTo(page.getByRole("region", { name: "Exchange", exact: true }).getByRole("heading"), { sourcePosition: { x: 8, y: 8 } });
    await wants("the block to land back", order, "write,ask,kind,tell,done,wait,swap");
    // Deleting says what else changes, and Undo brings it all back.
    await block("ask").focus();
    await page.keyboard.press("Delete");
    await page.getByText("Deleted “Good to send?”. The workflow “Refund desk” starts when a request gets here. It won’t start this way any more.").waitFor();
    await button("Undo").click();
    await block("ask").waitFor();
    if (await page.evaluate(() => document.activeElement?.dataset.editStep) !== "ask") throw Error("Undo didn't go back to the block");
    await block("write").focus();
    await page.keyboard.press("Delete");
    await page.getByText(/uses the draft from Write a reply, which will be missing\./).waitFor();
    await page.getByText(/If sent back on “Good to send\?” now leads nowhere\./).waitFor();
    await pictures("deleted-desktop");
    await button("Undo").click();
    await block("write").waitFor();
    // A loop without an end is said on its block, and again before it is saved.
    await press("wait");
    await page.locator('[data-flow-zone-panel="wait"]').waitFor();
    const spot = page.locator('[data-block="swap"]'), endless = "This goes round and never reaches an end. Choose another step to go on to.";
    await press("swap");
    await page.getByLabel("Then", { exact: true }).selectOption("wait");
    await page.getByLabel("Step name").fill("Send a new one");
    await press("wait");
    await page.getByLabel("When they reply").selectOption("swap");
    await page.getByLabel("If no reply").selectOption("swap");
    await spot.getByText(endless).waitFor();
    await pictures("open-desktop");
    await button("Save workflow").click();
    const asks = page.getByRole("group", { name: "Save it like this?" });
    await asks.getByText(endless).waitFor();
    await pictures("wrong-desktop");
    await button("Keep editing").click();
    await press("swap");
    await page.getByLabel("Then", { exact: true }).selectOption("");
    await spot.getByText(endless).waitFor({ state: "detached" });
    // Someone else saves first. Both changes are kept, and the one we both made is named.
    const now = await saved();
    await save(now.map(one => one.id === "tell" ? { ...one, message: "Refund it today" } : one.id === "swap" ? { ...one, message: "Theirs" } : one));
    await button("Save workflow").click();
    await page.getByText("Someone else changed this workflow, so it isn’t saved yet. Their changes and yours are both here now. You both changed “Send a new one”, and yours is kept. Look it over, then save.").waitFor();
    await wants("their words to come in", () => word("tell", "message").textContent(), "Refund it today");
    await pictures("conflict-desktop");
    // The same steps, drawn, one press away.
    await button("Drawing").click();
    await page.locator('[data-zone="wait"]').waitFor();
    await button("Blocks").click();
    // Typing on takes the message away. What we both changed is said again before it is saved.
    await page.getByLabel("Workflow name").press("End");
    await page.keyboard.type("!");
    await button("Save workflow").click();
    await asks.getByText("You both changed “Send a new one”, and yours is kept.").waitFor();
    await button("Save anyway").click();
    await button("Save workflow").waitFor({ state: "detached" });
    const kept = await saved(), of = key => kept.find(one => one.id === key);
    if (of("tell").message !== "Refund it today" || of("swap").message !== "Send a new one: {{stage.write}}" || of("kind").options[1].to !== "wait" || of("wait").next !== "swap") throw Error("Not both were saved: " + JSON.stringify(kept.map(one => [one.id, one.next, one.message])));

    // I send “Refund” to a step someone else deletes meanwhile. Where it leads now is said, and asked again before it is saved.
    await page.goto(`${base}/flows/${id}?edit=1`);
    await press("kind");
    await page.getByLabel("Button 1 goes to").selectOption("swap");
    await page.getByLabel("Step name").fill("What kind?");
    await save((await saved()).filter(one => one.id !== "swap").map(one => one.id === "wait" ? { ...one, next: null, onFail: null } : one));
    await button("Save workflow").click();
    await button("Save anyway").click(); // “Tell the shop team” is left with nothing leading to it.
    const lost = "“Refund” on “What kind?” led to “Send a new one”, which they deleted. It now goes to “Tell the shop team”.";
    await page.getByText(lost).waitFor();
    await button("Save workflow").click();
    await asks.getByText(lost).waitFor();
    await pictures("lost-desktop");
    if ((await saved()).find(one => one.id === "kind").options[0].to !== "tell") throw Error("It was saved before it was seen");
    await button("Save anyway").click();
    await button("Save workflow").waitFor({ state: "detached" });
    // While the steps can't be checked, saving asks first.
    await page.route("**/engine/workflows/edit?*", route => route.fulfill({ status: 409, json: { said: "Couldn’t load workflows." } }));
    await page.goto(`${base}/flows/${id}?edit=1`);
    await button("Try again").waitFor();
    await button("Drawing").click();
    await page.getByLabel("Workflow name").fill("Late parcels");
    await button("Save workflow").click();
    await asks.getByText("The steps couldn’t be checked").waitFor();
    if ((await flowView(id)).flow.name === "Late parcels") throw Error("It was saved unchecked");
    await page.unroute("**/engine/workflows/edit?*");
    // Another script is told what the step gives it, and that can be taken away there.
    for (const name of ["restock", "report"]) await post("scripts", { name, about: name, body: "echo ok", timeoutMinutes: "2", language: "shell" });
    await save([...(await saved()).map(one => one.id === "wait" ? { ...one, next: "swap" } : one), at("run", "Run it", "check", 900, 560, null, { script: "restock", runIn: "folder", secrets: ["CRM_KEY"], browser: true }), at("swap", "Send a new one", "notify", 900, 280, "run", { message: "Swap it" })]);
    page.once("dialog", dialog => void dialog.accept());
    await page.goto(`${base}/flows/${id}?edit=1`);
    await word("run", "script").click();
    await page.locator(".wb-setting").getByLabel("Script", { exact: true }).selectOption("report");
    await page.getByText("It gets CRM_KEY.").waitFor();
    await page.getByText("It may start a browser.").waitFor();
    await pictures("script-desktop");
    await button("Take the secrets away").click();
    await button("Take the browser away").click();
    await page.getByText("It gets CRM_KEY.").waitFor({ state: "detached" });
    await page.keyboard.press("Escape");
    await button("Save workflow").click();
    await button("Save workflow").waitFor({ state: "detached" });
    const run = (await saved()).find(one => one.id === "run");
    if (run.script !== "report" || run.secrets?.length || run.browser) throw Error("The script still gets what was taken away: " + JSON.stringify(run));
    await save(kept);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/flows/${id}?edit=1`);
    await block("write").waitFor();
    const [first, second] = await Promise.all(["Refund", "Exchange"].map(name => page.getByRole("region", { name, exact: true }).boundingBox()));
    if (second.y < first.y + first.height) throw Error("The branches aren't one below the other");
    await pictures("phone");
    await press("tell");
    await page.getByLabel("Step name").waitFor();
    await pictures("open-phone");
    await button("Done").click();
    await press("write");
    await button("Delete step").click();
    await page.getByText(/uses the draft from Write a reply, which will be missing\./).waitFor();
    await pictures("deleted-phone");
    await button("Save workflow").click();
    await asks.waitFor();
    await pictures("wrong-phone");
    await button("Keep editing").click();
    await button("Undo").click();
    await block("write").waitFor();
    await word("tell", "message").click();
    await page.getByRole("textbox", { name: "Message" }).fill("Refund it now");
    await pictures("word-phone");
    await button("Done").click();
    await page.locator('[data-add-step="swap/next"]').click();
    await page.getByLabel("Search steps").fill("finish");
    await page.locator('[data-step-kind="done"]').click();
    await button("Done").click();
    await save((await saved()).map(one => one.id === "tell" ? { ...one, message: "Theirs again" } : one));
    await button("Save workflow").click();
    await page.getByText("You both changed “Tell the shop team”, and yours is kept.").waitFor();
    await pictures("conflict-phone");
    await button("Save workflow").click();
    await button("Save anyway").click();
    await page.locator("[data-workflow-editor]").waitFor({ state: "detached" });
    const last = await saved();
    if (last.find(one => one.id === "tell").message !== "Refund it now" || last.find(one => one.id === "swap").next !== "finish") throw Error("The phone's changes weren't saved");
  } finally { await page.emulateMedia({ colorScheme: null }); await page.setViewportSize(original); }
  return { flow: id };
});

await journey("steps", SCRIPTED, "What is said for the next step isn't lost when its place goes, the workflow is saved or the page is left", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { id } = await drawn("Damaged parcels", [at("new", "New requests", "inbox", 0, 0, "ask"), at("ask", "Go ahead?", "approval", 300, 0, "tell", { toOwner: true }), at("tell", "Tell the shop team", "notify", 600, 0, null, { message: "Look" })]);
  const box = page.locator("#workflow-say-text"), card = is => page.locator(`[data-say="${is}"]`), button = name => page.getByRole("button", { name, exact: true });
  const order = async () => (await page.locator("[data-edit-step]").evaluateAll(all => all.map(one => one.dataset.editStep))).join();
  const press = key => page.locator(`[data-edit-step="${key}"]`).click({ position: { x: 8, y: 8 } });
  const warns = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const thanks = { role: "step", when: [/Thank them/], times: 1, answer: { blocks: [{ kind: "notify", set: { message: "Thanks" } }] } };
  script(thanks);
  await page.goto(`${base}/flows/${id}?edit=1`);
  await press("ask");
  if (await warns()) throw Error("Leaving warns with nothing to lose");
  await box.fill("Thank them");
  if (!await warns()) throw Error("Leaving loses the words without a question");
  await box.press("Enter");
  await card("made").waitFor();
  if (!await warns()) throw Error("Leaving loses the answer without a question");
  // Its place goes away. It isn't put anywhere else by itself: the reason and the words are there, and it can be said again or let go.
  await press("ask");
  await button("Delete step").click();
  await card("cant").getByText("Its place in the workflow is gone. Say it again.").waitFor();
  await shot("say-gone");
  if (await box.inputValue() !== "Thank them") throw Error("The words are gone");
  script(thanks);
  await box.press("Enter");
  await card("made").waitFor();
  await button("Don’t add").click();
  await card("made").waitFor({ state: "detached" });
  // Saved while it is being thought about, the words stay.
  script({ ...thanks, hold: true });
  await box.fill("Thank them");
  await box.press("Enter");
  await card("thinking").waitFor();
  await button("Save workflow").click();
  await page.getByText("Saved. The step you’re saying is still here.").waitFor();
  await card("thinking").waitFor();
  if ((await order()) !== "new,tell" || (await flowView(id)).stages.some(one => one.id === "ask")) throw Error("It wasn't saved");
  await button("Stop").click();
  if (await box.inputValue() !== "Thank them") throw Error("Saving lost the words");
  return { flow: id };
});

await journey("steps", SCRIPTED, "The next step is said, asked about, shown filled in from a real request, changed and kept, at a desk and on a phone; nothing changes before Keep", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { id, post } = await drawn("Late parcels", [at("new", "New requests", "inbox", 0, 0, "ask"), at("ask", "Refund it?", "approval", 300, 0, "done", { toOwner: true }), at("done", "Done", "done", 600, 0, null)]);
  await post("cards", { title: "Parcel 42 is late", description: "Where is parcel 42? priya@example.com" });
  const before = JSON.stringify((await flowView(id)).stages), original = page.viewportSize(), button = name => page.getByRole("button", { name, exact: true });
  const box = page.locator("#workflow-say-text"), card = is => page.locator(`[data-say="${is}"]`), order = () => page.locator("[data-edit-step]").evaluateAll(all => all.map(one => one.dataset.editStep));
  script({ role: "step", when: [/Tell the team/], unless: [/Shop team/], times: 1, hold: true, answer: { question: "Who should hear about it?", options: ["Shop team", "Everyone"] } });
  script({ role: "step", when: [/Shop team/], unless: [/Say thanks/], times: 1, answer: { blocks: [{ kind: "notify", set: { message: "Late: {{card.title}}" } }] } },
    { role: "step", when: [/Say thanks/], times: 1, answer: { blocks: [{ kind: "draft", set: { instructions: "Thank them for {{card.title}}." } }, { kind: "notify", set: { message: "{{stage.$1}}" } }] } },
    { role: "draft", when: [/Thank them/], answer: { text: "Thanks for telling us about parcel 42." } },
    { role: "step", when: [/Email each customer/], times: 1, answer: { why: "One block can’t send each person their own email." } });
  const pictures = async name => {
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      if (await page.evaluate(() => [document.documentElement, document.querySelector("[data-blocks]")].some(one => one && one.scrollWidth > one.clientWidth + 1))) throw Error(`${name} is wider than the screen`);
      await shot(`say-${name}-${colorScheme}`);
    }
    await page.emulateMedia({ colorScheme: null });
  };
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${base}/flows/${id}?edit=1`);
    await page.locator('[data-edit-step="new"]').click({ position: { x: 8, y: 8 } });
    await box.fill("Tell the team");
    // Its place shows while it is being said: right after the chosen block.
    await card("place").waitFor();
    if (!await page.locator('.wb-item:has([data-block="new"]) [data-say]').count()) throw Error("The next step doesn't go after the chosen block");
    await pictures("place-desktop");
    await page.keyboard.press("Enter");
    await card("thinking").waitFor();
    await pictures("thinking-desktop");
    // Stopped, the words are back.
    await button("Stop").click();
    if (await box.inputValue() !== "Tell the team") throw Error("Stopping lost the words");
    script({ role: "step", when: [/Tell the team/], unless: [/Shop team/], times: 1, answer: { question: "Who should hear about it?", options: ["Shop team", "Everyone"] } });
    await box.press("Enter");
    await card("asks").getByText("Who should hear about it?").waitFor();
    await pictures("asks-desktop");
    await button("Shop team").click();
    await card("made").getByText("Late: Parcel 42 is late").waitFor();
    await card("made").getByText("Using Priya’s request, “Parcel 42 is late”. Nothing was sent.").waitFor();
    await button("Change something").click();
    if (!await box.evaluate(el => el === document.activeElement)) throw Error("Change something doesn't go to the box");
    await box.fill("Say thanks in it");
    await page.keyboard.press("Enter");
    await card("made").getByText("Thanks for telling us about parcel 42.").first().waitFor();
    await card("made").getByText("How it is saved").first().click();
    await pictures("made-desktop");
    if ((await order()).join() !== "new,ask,done" || JSON.stringify((await flowView(id)).stages) !== before) throw Error("Something changed before Keep");
    await button("Keep").click();
    await card("made").waitFor({ state: "detached" });
    const kept = await order();
    if (kept.length !== 5 || kept[0] !== "new" || kept[3] !== "ask") throw Error("The steps were kept elsewhere: " + kept);
    if (await page.evaluate(() => document.activeElement?.dataset.editStep) !== kept[2]) throw Error("Keeping lost focus");
    if (await page.getByText("Not tried yet").count() !== 2) throw Error("The new blocks don't say they weren't tried");
    await pictures("kept-desktop");
    await button("Save workflow").click();
    await button("Save workflow").waitFor({ state: "detached" });
    const stages = (await flowView(id)).stages, one = key => stages.find(s => s.id === key);
    if (one("new").next !== kept[1] || one(kept[1]).next !== kept[2] || one(kept[2]).next !== "ask" || one(kept[2]).message !== `{{stage.${kept[1]}}}`) throw Error("Not saved as said: " + JSON.stringify(stages));

    // What can't be done offers a block with the same words, on a phone.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${base}/flows/${id}?edit=1`);
    await box.fill("Email each customer");
    await pictures("place-phone");
    await button("Send").click();
    await card("cant").getByText("One block can’t send each person their own email.").waitFor();
    if (await box.inputValue() !== "Email each customer") throw Error("The words are gone");
    await pictures("cant-phone");
    await button("Look something up").click();
    await card("cant").waitFor({ state: "detached" });
    await button("Save workflow").click();
    await page.locator("[data-workflow-editor]").waitFor({ state: "detached" });
    if ((await flowView(id)).stages.find(s => s.kind === "report")?.instructions !== "Email each customer") throw Error("The words didn't go into the block");
  } finally { await page.emulateMedia({ colorScheme: null }); await page.setViewportSize(original); }
  return { flow: id };
});

await journey("steps", SCRIPTED, "Steps are found by name, added in line, copied, moved from the keyboard, deleted and brought back, at a desk and on a phone", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const { id, post } = await drawn("Returns", [at("new", "New returns", "inbox", 0, 0, "look"), at("look", "Look into it", "report", 300, 0, "decide", { instructions: "Find the order." }),
    at("decide", "Refund it?", "approval", 600, 0, "stock", { toOwner: true, onFail: "look" }), at("stock", "Update the stock count", "notify", 600, 280, "tell", { message: "Count it" }),
    at("tell", "Tell the shop team", "notify", 300, 280, "done", { message: "Refunded" }), at("done", "Done", "done", 0, 280, null)]);
  await post("triggers", { trigger: JSON.stringify({ kind: "button", label: "Report a return", zone: "look" }) });
  const original = page.viewportSize();
  const panel = key => page.locator(`[data-flow-zone-panel="${key}"]`);
  const button = name => page.getByRole("button", { name, exact: true });
  const zones = () => page.locator("[data-zone]").evaluateAll(all => all.map(el => { const { x, y, width, height } = el.getBoundingClientRect(); return { id: el.dataset.zone, x, y, right: x + width, bottom: y + height }; }));
  // Nothing in the drawing, the box that starts cards included, sits on a step; and the selected step is in sight.
  const tidy = async (what, selected) => {
    let problem;
    await until(`the canvas to settle once ${what}`, async () => {
      const all = await zones(), starts = await page.locator("[data-trigger-group]").evaluate(el => { const { x, y, width, height } = el.getBoundingClientRect(); return { id: "Starts cards", x, y, right: x + width, bottom: y + height }; });
      const on = [...all, starts].flatMap(a => all.filter(b => a.id !== b.id && a.x < b.right - 1 && b.x < a.right - 1 && a.y < b.bottom - 1 && b.y < a.bottom - 1).map(b => `${a.id} covers ${b.id}`));
      const room = await page.locator(".react-flow").boundingBox(), bar = await page.locator(".fl-zoom").boundingBox(), one = all.find(z => z.id === selected);
      problem = on[0] ?? (selected && (!one || one.x < room.x || one.right > room.x + room.width || one.y < room.y || one.bottom > bar.y) ? selected + " is hidden" : undefined);
      return !problem;
    }, { timeoutMs: 5_000, everyMs: 100, seen: () => problem });
  };
  const linked = async wanted => { const { stages, start } = await flowView(id), path = []; for (let s = stages.find(one => one.id === start); s; s = stages.find(one => one.id === s.next)) { if (path.includes(s.id)) throw Error("Cards go round: " + path.join(" → ") + " → " + s.id); path.push(s.id); } if (path.join() !== wanted) throw Error(`the steps lead ${path.join()}, not ${wanted}`); };
  try {
    await page.setViewportSize({ width: 1280, height: 800 });
    // One press from the list of workflows to its steps.
    await page.goto(base + "/flows");
    await page.getByRole("link", { name: /^Edit Returns/ }).first().click();
    await button("Save workflow").waitFor();
    if (new URL(page.url()).search) throw Error("The address still asks to edit");
    await button("Drawing").click();
    await tidy("opened");
    for (const key of ["decide", "stock"]) { await page.locator(`[data-zone="${key}"]`).click({ position: { x: 24, y: 14 } }); await panel(key).waitFor(); await tidy("selected", key); }
    // Return takes the step called what was typed, and it goes between the two.
    await button("Add step").click();
    await page.getByLabel("Search steps").fill("wait");
    await page.keyboard.press("Enter");
    await panel("wait").waitFor();
    if (await page.getByLabel("When they reply").inputValue() !== "tell") throw Error("The new step doesn't go on to what came next");
    await tidy("added", "wait");
    await shot("workflow-added-desktop");
    // Moved from the keyboard, focus stays on the way to move it again.
    await button("Move up").focus();
    await page.keyboard.press("Enter");
    await until("the step to move up", async () => await page.getByLabel("When they reply").inputValue() === "stock");
    if (!await page.evaluate(() => document.activeElement?.hasAttribute("data-move-step"))) throw Error("Moving a step lost focus");
    await tidy("moved", "wait");
    await button("Move down").click();
    await page.locator('[data-zone="stock"]').click({ position: { x: 24, y: 14 } });
    await button("Copy step").click();
    await panel("update-the-stock-count").waitFor();
    if (await page.getByLabel("Step name").inputValue() !== "Update the stock count copy" || await page.getByLabel("Message", { exact: true }).inputValue() !== "Count it") throw Error("The copy isn't the same step");
    await tidy("copied", "update-the-stock-count");
    await shot("workflow-copied-desktop");
    // Where something starts cards it says so at once, and nothing goes. It lines up with the canvas under it.
    await button("Fit").click();
    await page.locator('[data-zone="look"]').click({ position: { x: 24, y: 14 } });
    await button("Delete step").click();
    const refusal = page.getByText("The “Report a return” button starts here. Under Starts, remove it or choose another step first.");
    await refusal.waitFor();
    await panel("look").waitFor();
    const [said, canvas] = [await page.locator(".fl-said").locator("> *").first().boundingBox(), await page.locator(".fl-vp").boundingBox()];
    if (Math.abs(said.x - canvas.x) > 1) throw Error(`the refusal starts at ${said.x}, the canvas at ${canvas.x}`);
    await shot("workflow-delete-refused-desktop");
    // Deleted from the keyboard on the canvas, and brought back.
    await button("Fit").click();
    await page.locator('[data-zone="tell"]').click({ position: { x: 24, y: 14 } });
    await page.keyboard.press("Delete");
    await page.getByText("Deleted “Tell the shop team”.").waitFor();
    await page.locator('[data-zone="tell"]').waitFor({ state: "detached" });
    await shot("workflow-deleted-desktop");
    await button("Undo").click();
    await panel("tell").waitFor();
    if (!await panel("tell").evaluate(el => el.querySelector("h2") === document.activeElement)) throw Error("Undo lost the restored step’s heading");
    if (await page.getByLabel("Then", { exact: true }).inputValue() !== "done" || await button("Undo").count()) throw Error("Undo didn't bring the step back as it was");
    await button("Save workflow").click();
    await button("Save workflow").waitFor({ state: "detached" });
    await linked("new,look,decide,stock,update-the-stock-count,wait,tell,done");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + "/flows");
    await page.getByRole("link", { name: /^Edit Returns/ }).first().click();
    const editor = page.locator("[data-workflow-editor]"), row = key => editor.locator(`[data-edit-step="${key}"]`);
    // On the block itself: its words open their own setting.
    const press = key => row(key).click({ position: { x: 8, y: 8 } });
    await press("decide");
    // Long choices stop short of the arrow at the end of the field.
    if (parseFloat(await editor.getByLabel("Who decides").evaluate(el => getComputedStyle(el).paddingRight)) < 28) throw Error("A choice runs under its arrow");
    await button("Done").click();
    await press("tell");
    await button("Copy step").click();
    await panel("tell-the-shop-team").waitFor();
    await button("Done").click();
    await press("look");
    await button("Delete step").click();
    await refusal.waitFor();
    await button("Done").click();
    await press("wait");
    await button("Delete step").click();
    await editor.getByText("Deleted “Wait”.").waitFor();
    await row("wait").waitFor({ state: "detached" });
    await shot("workflow-deleted-phone");
    await press("tell");
    await panel("tell").waitFor();
    await button("Undo").click();
    if (!await row("wait").evaluate(el => el === document.activeElement)) throw Error("Undo lost the restored step on the phone");
    await press("wait");
    await button("Delete step").click();
    // Undo goes once anything else changes.
    await editor.getByLabel("Workflow name").fill("Returns desk");
    await button("Undo").waitFor({ state: "detached" });
    await button("Save workflow").click();
    await editor.waitFor({ state: "detached" });
    await linked("new,look,decide,stock,update-the-stock-count,tell,tell-the-shop-team,done");
  } finally { await page.setViewportSize(original); }
  return { flow: id };
});

await journey("steps", SCRIPTED, "Web request, email and tool steps reach outside for real: a web server, a mail server and an MCP tool", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const calls = [];
  const web = createHttpServer((request, response) => { let body = ""; request.on("data", chunk => { body += chunk; }); request.on("end", () => { calls.push({ url: request.url, auth: request.headers["authorization"], body }); response.writeHead(201, { "content-type": "application/json" }); response.end('{"ticket": "T-1042"}'); }); });
  await new Promise(done => web.listen(0, "127.0.0.1", done));
  const mail = await mailSink();
  const echo = join(root, "echo-mcp.mjs");
  writeFileSync(echo, `import { createInterface } from "node:readline";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "initialize") reply(message.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "chat", version: "1" } });
  else if (message.method === "tools/list") reply(message.id, { tools: [{ name: "post_message", inputSchema: { type: "object" } }] });
  else if (message.method === "tools/call") reply(message.id, { content: [{ type: "text", text: "posted to " + message.params.arguments.channel + ": " + message.params.arguments.text }] });
});
`);
  try {
    // Settings → Email, through the page, and its test email.
    await page.goto(`${base}/settings/alerts#email`);
    await page.waitForSelector("#email-form #email-host");
    await page.fill("#email-host", "127.0.0.1"); await page.fill("#email-port", String(mail.port)); await page.fill("#email-from", "team@shop.example");
    // Saving the mail account is a credential act: alex's password, typed in the save's popover.
    if (!(await kitSave(page, page.locator("#email-form"), { password: alexPassword }))) throw new Error("Save email had nothing to save");
    await page.locator("#email details.k-disclose:has(#email-form)").evaluate(el => { el.open = true; });
    await Promise.all([page.waitForNavigation(), page.click('#email button:has-text("Send a test email")')]);
    await until("the test email", async () => mail.received.length === 1, { timeoutMs: 15_000, everyMs: 500 });
    await shot("settings-email");
    // A project tool, added the way the Tools page adds one, and tested.
    const csrf = await page.locator('input[name="csrf"]').first().inputValue();
    for (const form of [{ action: "add-custom", name: "chat", transport: "stdio", target: `${process.execPath} ${echo}`, password: alexPassword }, { action: "test", name: "chat" }]) {
      const answered = await page.request.post(`${base}/settings/tools/change`, { form: { csrf, repo, shown: repo, ...form }, headers: await keyedHeaders(page, { origin: base }), maxRedirects: 0 });
      if (answered.status() >= 400) throw new Error(`the Tools page refused ${form.action}: ${answered.status()}`);
    }
    // The flow: call the web server, post to the tool, email whoever asked.
    // Flows → New → a template's page: name it, then create what it previews.
    await page.goto(`${base}/flows/new/blank`);
    await page.fill('form[data-gallery-use] input[name="name"]', "Intake");
    const id = await createGalleryFlow(page);
    const view = await flowView(id);
    const zone = x => ({ x, y: 0, w: 260, h: 300, color: "blue" });
    const none = { instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null };
    const drawing = { version: 1, start: "call", stages: [
      { ...none, id: "call", title: "Log it", kind: "request", zone: zone(0), request: { method: "POST", url: `http://127.0.0.1:${web.address().port}/tickets`, headers: { Authorization: "Bearer {{secret.DESK_TOKEN}}" }, body: '{"subject": "{{card.title}}", "from": "{{card.email}}"}' }, next: "post", onFail: "inbox" },
      { ...none, id: "post", title: "Tell the team", kind: "tool", zone: zone(300), tool: { server: "chat", name: "post_message", args: '{"channel": "#support", "text": "{{card.title}} ({{stage.call}})"}' }, next: "mail", onFail: "inbox" },
      { ...none, id: "mail", title: "Email them", kind: "email", zone: zone(600), email: { to: "{{card.email}}", subject: "We got it: {{card.title}}", body: "Thanks! Your ticket: {{stage.call}}" }, next: "done", onFail: "inbox" },
      { ...view.stages.find(one => one.id === "inbox"), next: null, zone: { x: 300, y: 380, w: 260, h: 300, color: "slate" } },
      { ...view.stages.find(one => one.id === "done"), zone: zone(900) },
    ] };
    const saved = await page.request.post(`${base}/flows/${id}/save`, { form: { csrf, name: "Intake", owner: "alex", revision: String(view.flow.revision), definition: JSON.stringify(drawing) }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
    if (!saved.ok()) throw new Error(`the drawing wasn't saved: ${await saved.text()}`);
    const secret = `desk-${randomBytes(6).toString("hex")}`;
    const kept = await page.request.post(`${base}/flows/${id}/secrets`, { form: { csrf, name: "DESK_TOKEN", value: secret }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
    if (!kept.ok()) throw new Error(`the secret wasn't saved: ${await kept.text()}`);
    await page.reload(); await page.waitForSelector("[data-zone]");
    await page.click('button:has-text("New run")');
    await page.fill('input[aria-label="Title"]', "Printer on fire");
    await page.fill('textarea[aria-label="Details"]', "It's smoking. Reach me at priya@example.com");
    await page.click('button:has-text("Start run")');
    const card = await until("the card to be done", async () => (await flowView(id)).cards.find(one => one.title === "Printer on fire" && one.state === "done"), { timeoutMs: 90_000, everyMs: 2000 });
    const problems = [];
    if (calls[0]?.auth !== `Bearer ${secret}` || !calls[0]?.body.includes('"from":"priya@example.com"')) problems.push(`the web server got ${JSON.stringify(calls[0])}`);
    const posted = card.outputs.find(one => one.stage === "post")?.text ?? "";
    if (posted !== 'posted to #support: Printer on fire ({"ticket": "T-1042"})') problems.push(`the tool answered ${posted}`);
    const email = mail.received[1];
    if (email?.to[0] !== "<priya@example.com>" || !email.data.includes('Thanks! Your ticket: {"ticket": "T-1042"}')) problems.push(`the email was ${JSON.stringify(email)}`);
    const logs = rows(`SELECT log FROM flow_step_run r JOIN flow_card c ON c.id = r.card WHERE c.flow = ${id}`).map(one => one.log ?? "").join("\n");
    if (logs.includes(secret)) problems.push("the secret reached a run log");
    if (problems.length > 0) throw new Error(problems.join("; "));
    await page.reload(); await page.waitForSelector("[data-zone]");
    await shot("outside-steps");
    return { request: calls[0].url, tool: posted, emails: mail.received.length };
  } finally {
    web.close(); mail.server.close();
  }
});

// A successful worker read says nothing about this browser's ability to write after the crash.
async function reconnectAfterCrash() {
  const workflow = "/flows/new/blank";
  await watchHydration(page);
  await page.goto(base + workflow);
  await untilHydrated(page);
  const form = page.locator("form[data-gallery-use]");
  const name = form.locator('input[name="name"]');
  const draft = "Check stock and order paper cups for next week’s delivery to the Seattle office";
  const send = form.locator("[data-send-result]");
  const reconnect = form.getByRole("link", { name: "Reconnect", exact: true });
  const create = page.getByRole("button", { name: "Create workflow", exact: true });
  const checkDraft = async () => {
    if (await name.inputValue() !== draft || !await send.isChecked()) throw Error("Reconnecting lost the workflow draft.");
  };

  if (await create.count()) throw Error("The restarted console still offers to create a workflow before reconnecting.");
  await name.fill("");
  await reconnect.waitFor();
  await name.fill(draft);
  await send.check();
  await name.press("Enter");
  const original = page.viewportSize();
  try {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await reconnect.scrollIntoViewIfNeeded();
      await assertNoHorizontalOverflow(page, "Reconnect");
      const box = await reconnect.boundingBox();
      if (!box || box.height < (size.width === 390 ? 44 : 32)) throw Error("Reconnect is too small to press.");
      await shot(`workflow-reconnect-${size.width}`);
    }
    const [login] = await Promise.all([page.context().waitForEvent("page"), reconnect.click()]);
    try {
      await login.waitForURL(url => url.origin === base && url.pathname === "/login/rekey" && url.searchParams.get("return") === workflow);
      const submit = login.getByRole("button", { name: "Reconnect" });
      const destination = login.locator('form[action="/login/rekey"] input[name="return"]');
      if (await destination.inputValue() !== workflow) throw Error("Reconnect lost the workflow address.");
      await login.fill("#rekey-password", "wrong-fixture-password");
      await submit.click();
      await login.locator(".k-refusal [role=alert]").waitFor();
      if (await destination.inputValue() !== workflow) throw Error("The password error lost the workflow address.");
      await checkDraft();
      if (await create.count()) throw Error("A refused reconnect enabled workflow creation.");
      await login.fill("#rekey-password", alexPassword);
      await Promise.all([
        login.waitForURL(base + workflow),
        submit.click(),
      ]);
      await login.getByRole("button", { name: "Create workflow", exact: true }).waitFor();
      await create.waitFor();
    } finally {
      await login.close();
    }
    await checkDraft();
    // Opting in changes the preview. Return to the exact terms shown before reconnecting.
    await send.uncheck();
    await shot("workflow-reconnected-phone");
    const id = await createGalleryFlow(page);
    if ((await flowView(id)).flow.name !== draft) throw Error("The reconnected tab did not save the draft.");
  } finally {
    await page.setViewportSize(original);
  }
}

await journey("steps", SCRIPTED, "Toolroll is killed in the middle of a workflow: the step runs again by itself, the card says so, and the workflow finishes", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  const asked = [];
  const times = method => asked.filter(one => one === method).length;
  // The first look-up is never answered: Toolroll dies waiting for it. The second waits until its card has been read.
  let read = () => {};
  const web = createHttpServer((request, response) => {
    asked.push(request.method);
    const answer = () => { response.writeHead(200, { "content-type": "application/json" }); response.end('{"stock": 3}'); };
    if (request.method !== "GET") answer();
    else if (times("GET") > 1) read = answer;
  });
  await new Promise(done => web.listen(0, "127.0.0.1", done));
  try {
    await page.goto(`${base}/flows/new/blank`);
    await page.fill('form[data-gallery-use] input[name="name"]', "Restock");
    const id = await createGalleryFlow(page), view = await flowView(id), csrf = await page.locator('input[name="csrf"]').first().inputValue();
    const none = { instructions: null, planning: null, approver: null, message: null, close: null, script: null, sort: null };
    const call = (method, path) => ({ method, url: `http://127.0.0.1:${web.address().port}/${path}`, headers: {}, body: method === "GET" ? null : '{"order": "{{card.title}}"}' });
    const zone = x => ({ x, y: 0, w: 260, h: 300, color: "blue" });
    const drawing = { version: 1, start: "stock", stages: [
      { ...none, id: "stock", title: "Look up the stock", kind: "request", zone: zone(0), request: call("GET", "stock"), next: "order", onFail: null },
      { ...none, id: "order", title: "Place the order", kind: "request", zone: zone(300), request: call("POST", "orders"), next: "done", onFail: null },
      { ...view.stages.find(one => one.id === "done"), zone: zone(600) },
    ] };
    const saved = await page.request.post(`${base}/flows/${id}/save`, { form: { csrf, name: "Restock", owner: "alex", revision: String(view.flow.revision), definition: JSON.stringify(drawing) }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
    if (!saved.ok()) throw new Error(`the drawing wasn't saved: ${await saved.text()}`);
    await page.reload(); await page.waitForSelector("[data-zone]");
    await page.click('button:has-text("New run")');
    await page.fill('input[aria-label="Title"]', "Paper cups");
    await page.click('button:has-text("Start run")');
    const seen = async () => JSON.stringify({ asked, cards: (await flowView(id).catch(() => null))?.cards.map(one => [one.stage, one.state, one.waiting]) });
    await until("the stock to be looked up", async () => times("GET") === 1, { timeoutMs: 60_000, everyMs: 200, seen });
    await w.crash();
    // Nobody does anything: it is looked up again, and the card on the page says why.
    await until("the stock to be looked up again", async () => times("GET") === 2, { timeoutMs: 60_000, everyMs: 200, seen });
    await page.goto(`${base}/flows/${id}`);
    await page.locator("[data-card]", { hasText: "Paper cups" }).getByText("Toolroll restarted. This step is running again.").waitFor({ timeout: 15_000 });
    await shot("restarted-running-again");
    read();
    await until("the workflow to finish", async () => (await flowView(id)).cards.some(one => one.title === "Paper cups" && one.state === "done"), { timeoutMs: 60_000, everyMs: 500, seen });
    if (times("POST") !== 1) throw new Error(`the web server was asked ${asked.join(", ")}`);
    await reconnectAfterCrash();
    return { asked };
  } finally {
    web.closeAllConnections(); web.close();
  }
});

let buildCard = null;
await journey("build", REAL_MODEL, "A card goes all the way through with a real build, a real script and a person's decision", ["The lead draws a flow from plain words (real coding agent turn)"], async () => {
  if (skipBuild) throw new Skip("--skip-build");
  await page.goto(`${base}/flows/${flowId}`);
  await page.waitForSelector("[data-zone]");
  await page.click('button:has-text("New run")');
  await page.fill('input[aria-label="Title"]', "Add a greet function");
  await page.fill('textarea[aria-label="Details"]', "Add src/greet.js exporting greet(name) that returns `Hello, ${name}!`, with a node:test test in test/greet.test.js. Keep the existing tests passing.");
  await page.click('button:has-text("Start run")');
  const view = await until("the card on the canvas", async () => (await flowView(flowId)).cards.find(one => one.title === "Add a greet function"));
  buildCard = view.id;
  const zones = (await flowView(flowId)).stages;
  const build = zones.find(one => one.kind === "task"), script = zones.find(one => one.kind === "check"), review = zones.find(one => one.kind === "approval");
  // Move it to the build through the card's own panel.
  await page.locator(`[data-card="${buildCard}"]`).click();
  await page.selectOption("#flow-move", build.id);
  const filed = await until("the build zone to file a task", async () => (await flowView(flowId)).cards.find(one => one.id === buildCard)?.task?.id, { timeoutMs: 60_000 });
  say(`      filed task ${filed}; waiting for it to be ready to approve`);
  // Planning may run first; approval comes when the exact work is ready.
  await until("the task to wait for approval", async () => {
    const task = cli(["task", "show", filed]);
    const plan = rows(`SELECT plan FROM task_ref WHERE external_id = '${filed}'`)[0]?.plan ?? null;
    return task.scope !== null && task.scope.digest !== task.scope.approvedDigest && plan !== "requested" ? task : null;
  }, { timeoutMs: 8 * 60_000, everyMs: 4000 });
  const shownFiled = cli(["task", "show", filed]);
  const scope = shownFiled.scope;
  cli(["task", "approve", filed, "--yes", "--digest", scope.digest, "--terms", shownFiled.approvalTerms, ...auth]);
  say(`      approved; the worker builds it with ${w.agentProvider}`);
  await until("the card to reach the review zone", async () => {
    const card = (await flowView(flowId)).cards.find(one => one.id === buildCard);
    if (card?.stage === build.id && /failed|cancelled/i.test(card.waiting ?? "")) throw new Error(`the build stopped: ${card.waiting}`);
    return card?.stage === review.id ? card : null;
  }, { timeoutMs: 25 * 60_000, everyMs: 5000 });
  const scriptRun = rows(`SELECT state, exit_code, script, log FROM flow_step_run WHERE card = ${buildCard} AND stage = '${script.id}'`)[0];
  if (scriptRun?.state !== "passed" || scriptRun.exit_code !== 0) throw new Error(`the unit-tests script didn't pass: ${JSON.stringify(scriptRun)}`);
  // The kept log is the whole run, summary included: the seed's one test plus the agent's new one, on the built commit.
  const passedTests = Number(/# pass (\d+)/.exec(scriptRun.log ?? "")?.[1] ?? 0);
  if (passedTests < 2 || !/# fail 0/.test(scriptRun.log ?? "")) throw new Error(`the script's log should end with at least 2 passing tests and none failing: …${(scriptRun.log ?? "").slice(-400)}`);
  // The person decides, in the card's panel.
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.locator(`[data-card="${buildCard}"]`).click();
  await page.click('[data-flow-card-panel] button:has-text("Approve")');
  await until("the card to be done", async () => (await flowView(flowId)).cards.find(one => one.id === buildCard)?.state === "done");
  const branch = rows(`SELECT branch FROM run WHERE role = 'builder' AND outcome = 'built' ORDER BY id DESC LIMIT 1`)[0]?.branch;
  const changed = git("diff", "--name-only", baseSha, branch).split("\n");
  if (!changed.includes("src/greet.js")) throw new Error(`the build didn't add src/greet.js: ${changed.join(", ")}`);
  await shot("card-done");
  return { task: filed, branch, changed, scriptLog: scriptRun.log.slice(-300) };
});

let checksFlow = null;
await journey("triggers", SCRIPTED, "A failing script sends the card back, and Insights show where and why", ["Sign in and turn the lead chat on (first-run setup)"], async () => {
  // A script made on the Scripts panel.
  // Flows → New → a template's page: name it, then create what it previews.
  await page.goto(`${base}/flows/new/blank`);
  const csrf = await page.locator('input[name="csrf"]').first().inputValue();
  await page.fill('form[data-gallery-use] input[name="name"]', "Checks");
  checksFlow = await createGalleryFlow(page);
  await page.waitForSelector("[data-zone]");
  await page.click("[data-open-scripts]");
  if (await page.locator('[data-flow-scripts] button:has-text("New script")').count()) await page.click('[data-flow-scripts] button:has-text("New script")');
  const form = page.locator("[data-script-form]");
  await form.locator("label", { hasText: "Name" }).locator("input").fill("lint");
  await form.locator("label", { hasText: "What it checks" }).locator("input").fill("Fails on purpose: two lint problems");
  await form.locator("label", { hasText: "Script" }).locator("textarea").fill("echo \"2 problems found in src/math.js\" >&2\nexit 1");
  await form.locator('button[type="submit"]').click();
  await until("the lint script to be saved", async () => rows("SELECT name FROM flow_script WHERE name = 'lint' AND state = 'active'").length === 1);
  // The flow's drawing, saved through the canvas's own endpoint: Inbox → Lint (fails back to Inbox) → Done.
  const view = await flowView(checksFlow);
  const drawing = { version: 1, start: "inbox", stages: [
    { ...view.stages.find(one => one.id === "inbox"), next: "lint" },
    { id: "lint", title: "Lint", kind: "check", zone: { x: 300, y: 0, w: 260, h: 300, color: "blue" }, instructions: null, planning: null, approver: null, message: null, close: null, script: "lint", next: "done", onFail: "inbox" },
    { ...view.stages.find(one => one.id === "done"), zone: { x: 600, y: 0, w: 260, h: 300, color: "green" } },
  ] };
  const saved = await page.request.post(`${base}/flows/${checksFlow}/save`, { form: { csrf, name: "Checks", revision: String(view.flow.revision), definition: JSON.stringify(drawing) }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
  if (!saved.ok()) throw new Error(`saving the drawing answered ${saved.status()}: ${await saved.text()}`);
  await page.reload(); await page.waitForSelector('[data-zone="lint"]');
  // A card moved into Lint by hand.
  await page.click('button:has-text("New run")');
  await page.fill('input[aria-label="Title"]', "Check the math module");
  await page.click('button:has-text("Start run")');
  const card = await until("the card", async () => (await flowView(checksFlow)).cards.find(one => one.title === "Check the math module"));
  await page.locator(`[data-card="${card.id}"]`).click();
  await page.selectOption("#flow-move", "lint");
  await until("the worker to run lint and send the card back", async () => { const now = (await flowView(checksFlow)).cards.find(one => one.id === card.id); return now?.stage === "inbox" && now.history.some(line => /problem|failed/i.test(line.text)) ? now : null; }, { timeoutMs: 90_000, everyMs: 2000 });
  const note = rows(`SELECT note FROM flow_card WHERE id = ${card.id}`)[0]?.note ?? "";
  if (!/lint failed \(exit 1\)/.test(note) || !/2 problems found/.test(note)) throw new Error(`the card's note doesn't say why: ${note}`);
  // Insights, in the browser.
  await page.reload(); await page.waitForSelector("[data-zone]");
  await page.click('.k-seg[aria-label="View"] button:has-text("Runs")'); // Insights live under the flow's Runs view
  await page.waitForSelector("[data-flow-insights] table");
  const breaks = await page.locator("[data-flow-insights] section", { hasText: "Where it breaks" }).innerText();
  if (!/Lint/.test(breaks)) throw new Error(`Insights don't name Lint: ${breaks}`);
  await page.locator("[data-run] button").first().click();
  const log = await page.locator("[data-run-log]").innerText();
  if (!/2 problems found/.test(log)) throw new Error(`the run's log doesn't show the output: ${log.slice(0, 300)}`);
  await shot("insights");
  return { note, breaks: breaks.replace(/\s+/g, " ").slice(0, 200) };
});

await journey("triggers", SCRIPTED, "A script that starts a browser waits until a person allows browser use on the flow page, then runs", ["A failing script sends the card back, and Insights show where and why"], async () => {
  // The session's form token, from a page that carries it in a form.
  await page.goto(`${base}/flows/new/blank`);
  const token = await page.locator('input[name="csrf"]').first().inputValue();
  // A script saved on the Scripts panel's endpoint, and a zone that says it starts a browser (the editor's "Starts a browser").
  const savedScript = await page.request.post(`${base}/flows/${checksFlow}/scripts`, { form: { csrf: token, name: "smoke", about: "Opens the app in a browser", body: "echo opened the app", timeoutMinutes: "2", language: "shell" }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
  if (!savedScript.ok()) throw new Error(`saving the script answered ${savedScript.status()}: ${await savedScript.text()}`);
  const view = await flowView(checksFlow);
  const drawing = { version: 1, start: view.start, stages: [...view.stages.filter(one => one.id !== "done"),
    { id: "smoke", title: "Smoke test", kind: "check", zone: { x: 300, y: 360, w: 260, h: 300, color: "violet" }, instructions: null, planning: null, approver: null, message: null, close: null, script: "smoke", runIn: "folder", browser: true, next: "done", onFail: "inbox" },
    view.stages.find(one => one.id === "done")] };
  const saved = await page.request.post(`${base}/flows/${checksFlow}/save`, { form: { csrf: token, name: view.flow.name, revision: String(view.flow.revision), definition: JSON.stringify(drawing) }, headers: await keyedHeaders(page, { accept: "application/json", origin: base }) });
  if (!saved.ok()) throw new Error(`saving the drawing answered ${saved.status()}: ${await saved.text()}`);
  await page.goto(`${base}/flows/${checksFlow}`); await page.waitForSelector('[data-zone="smoke"]');
  if (!/Starts a browser · not allowed/.test(await page.locator('[data-zone="smoke"] [data-zone-browser]').innerText())) throw new Error("the browser zone doesn't say it isn't allowed");
  if (!/Allow browser for Smoke test\?/.test(await page.locator("[data-flow-browser-panel]").innerText())) throw new Error("the flow page doesn't ask to allow browser use");
  // A card moved into it waits, saying why, and offers Allow browser. Allow browser is the page's one primary now, so
  // New run is in More.
  await page.locator("[data-flow-menu]:visible").first().click();
  await page.locator(".k-pop-menu").getByText("New run", { exact: true }).click();
  await page.fill('input[aria-label="Title"]', "Smoke test tonight's build");
  await page.click('button:has-text("Start run")');
  const card = await until("the card", async () => (await flowView(checksFlow)).cards.find(one => one.title === "Smoke test tonight's build"));
  await page.locator(`[data-card="${card.id}"]`).click();
  await page.selectOption("#flow-move", "smoke");
  await until("the card to wait for browser use", async () => (await flowView(checksFlow)).cards.find(one => one.id === card.id)?.browserWait === true);
  await page.reload(); await page.waitForSelector('[data-zone="smoke"]');
  await page.locator(`[data-card="${card.id}"]`).click();
  await page.click("[data-card-allow-browser]");
  const panel = page.locator("[data-flow-browser-panel]");
  await panel.waitFor();
  // What else allowing means is folded under the terms; open it to read them all.
  await panel.locator("details.k-disclose").evaluate(node => { node.open = true; });
  const terms = (await panel.innerText()).replace(/\s+/g, " ");
  for (const want of ["Smoke test runs smoke v1", "headless Chromium", "Approval digest"]) if (!terms.includes(want)) throw new Error(`the preview doesn't say "${want}": ${terms.slice(0, 400)}`);
  await shot("browser-preview");
  await panel.locator('button:has-text("Allow browser")').click();
  // A step-up: the password popover, unless Passwordless is on.
  const pop = page.locator(".k-pop", { hasText: "Confirm with your password" });
  if (await pop.waitFor({ timeout: 3_000 }).then(() => true, () => false)) {
    await pop.locator('input[type="password"]').fill(alexPassword);
    await pop.locator('button[type="submit"]').click();
  }
  await until("the approval to be recorded", async () => rows(`SELECT signed_by FROM flow_browser_grant WHERE flow = ${checksFlow} AND revoked_at IS NULL`).length === 1);
  await until("the worker to run the smoke script and move the card on", async () => (await flowView(checksFlow)).cards.find(one => one.id === card.id)?.stage === "done");
  await page.reload(); await page.waitForSelector('[data-zone="smoke"]');
  const status = await page.locator('[data-flow-browser="allowed"]').innerText();
  if (!/Browser: allowed by alex/.test(status)) throw new Error(`the zone doesn't say it's allowed: ${status}`);
  await shot("browser-allowed");
  return { status };
});


const trigger = async (flow, fill) => {
  await page.goto(`${base}/flows/${flow}`); await page.waitForSelector("[data-zone]");
  await page.click("[data-open-triggers]"); await page.waitForSelector("[data-flow-triggers]");
  // The add form's own section: a trigger's row can carry its own (a webhook's signing), above it.
  await page.locator("[data-flow-triggers] details:has([data-add-trigger])").first().evaluate(node => { node.open = true; });
  const form = page.locator("[data-add-trigger]");
  await fill(form);
  // A trigger that opens a way in (a webhook, a public form) is a credential act: its form asks for the password.
  const asks = form.locator('input[type="password"]');
  if (await asks.count()) await asks.first().fill(alexPassword);
  // Wait for the save itself: the flow lists one more trigger once the console has saved it.
  const listed = page.locator("[data-flow-triggers] [data-trigger-row]");
  const before = await listed.count();
  await form.locator('button[type="submit"]').click();
  await until("the new trigger to be listed", async () => (await listed.count()) > before, { timeoutMs: 15_000 });
};
const pick = (form, label, value) => form.locator("label", { hasText: label }).locator("select").selectOption(value);
const type = (form, label, value) => form.locator("label", { hasText: label }).locator("input, textarea").first().fill(value);

await journey("triggers", SCRIPTED, "A button shared as a public form makes a card without signing in", ["A failing script sends the card back, and Insights show where and why"], async () => {
  await trigger(checksFlow, async form => { await pick(form, "What starts cards", "button"); await type(form, "Button name", "Report a bug"); await type(form, "Questions it asks", "What happened?\nWhere?"); });
  const row = page.locator("[data-trigger-row]", { hasText: "Report a bug" });
  // Sharing opens a way in, so it asks for the password inline before it shares.
  await row.locator("button", { hasText: "Share as a form" }).click();
  await row.locator('input[type="password"]').fill(alexPassword);
  await row.locator("button", { hasText: "Share as a form" }).click();
  await page.waitForSelector("[data-trigger-reveal]");
  const path = /\/hooks\/form\/[A-Za-z0-9_-]+/.exec(await page.locator("[data-trigger-reveal]").innerText())?.[0];
  if (path === undefined) throw new Error("no form link was shown");
  const form = await fetch(`${base}${path}`);
  const html = await form.text();
  if (form.status !== 200 || !html.includes("What happened?") || html.includes("Checks")) throw new Error(`the public form page is wrong (${form.status})`);
  const shown = /name="t" value="(\d+)"/.exec(html)[1];
  // The form drops a submission sent less than 2 s after its page was shown (it takes it for a bot's) and still says
  // "Thanks", so wait until the page's own shown time says it is old enough, not for a fixed pause.
  await until("the form to be old enough to send", async () => Date.now() - Number(shown) >= FORM_MIN_AGE_MS, { timeoutMs: 15_000, everyMs: 150 });
  const sent = await fetch(`${base}${path}`, { method: "POST", body: new URLSearchParams({ t: shown, website: "", a0: "Search is slow on the phone", a1: "The search page" }) });
  if (!(await sent.text()).includes("Thanks")) throw new Error("the form didn't thank the sender");
  const card = await until("the form's card", async () => (await flowView(checksFlow)).cards.find(one => one.title === "Search is slow on the phone"));
  return { source: card.source?.label };
});

await journey("triggers", SCRIPTED, "A webhook trigger makes a card from a posted JSON body", ["A failing script sends the card back, and Insights show where and why"], async () => {
  await trigger(checksFlow, async form => { await pick(form, "What starts cards", "webhook"); await type(form, "Title field", "alert.title"); });
  const path = /\/hooks\/flow\/[A-Za-z0-9_-]+/.exec(await page.locator("[data-trigger-reveal]").innerText())?.[0];
  if (path === undefined) throw new Error("no webhook address was shown");
  const sent = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": "e2e-1" }, body: JSON.stringify({ alert: { title: "Deploy failed on web-2" }, description: "Health check timed out" }) });
  if (sent.status !== 202) throw new Error(`the delivery answered ${sent.status}: ${await sent.text()}`);
  await until("the webhook's card", async () => (await flowView(checksFlow)).cards.find(one => one.title === "Deploy failed on web-2"));
  const again = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-request-id": "e2e-1" }, body: JSON.stringify({ alert: { title: "Deploy failed on web-2" } }) });
  // A repeat is said for what it was (v126): received before, never a second card.
  if (!(await again.text()).includes("Already received")) throw new Error("the same delivery wasn't recognised as a repeat");
  if ((await flowView(checksFlow)).cards.filter(one => one.title === "Deploy failed on web-2").length !== 1) throw new Error("the same delivery made a second card");
});

await journey("triggers", SCRIPTED, "A GitHub trigger checks a repository through gh (Check now), with gh scripted", ["A failing script sends the card back, and Insights show where and why"], async () => {
  // gh is the world's scripted stand-in (isolated-env.mjs): it answers the calls a trigger makes and records them, and
  // never reaches anyone's GitHub login. The person's own gh is not on this world's PATH.
  // A real-model run keeps the person's own computer, gh included: only with --live-gh (off by default; the owner says
  // when), which checks a real repository through the person's own gh login.
  if (!w.scripted && !flag("--live-gh")) throw new Skip("live gh lane: off unless --live-gh (it uses the person's own GitHub login)");
  if (spawnSync("gh", ["auth", "status"], { stdio: "ignore", timeout: 15_000, env: checkedEnv() }).status !== 0) throw new Error(w.scripted ? "the world's gh stand-in didn't answer" : "gh isn't signed in (--live-gh)");
  await trigger(checksFlow, async form => { await pick(form, "What starts cards", "github"); await type(form, "Repository", "ap9000/standing-orders"); await pick(form, "Watch", "checks"); });
  const row = page.locator("[data-trigger-row]", { hasText: "Failed checks on main" });
  await row.locator("button", { hasText: "Check now" }).click();
  await until("the check's answer", async () => /Nothing new|Added/.test(await row.innerText()), { timeoutMs: 45_000 });
  return { status: (await row.innerText()).replace(/\s+/g, " ").slice(0, 160) };
});

const scheduleAddedAt = Date.now();
const fast = w.flowSpeedup > 1;
// Scripted: "every 5 minutes", the shortest there is, which this world's flow clock (FLOW_SPEEDUP times faster,
// src/flow-clock.ts) fires about every ten seconds. On the real clock (--journeys all/real): daily at the next whole
// minute at least 45 s away (UTC), which fires in about a minute.
const fireAt = new Date(Math.ceil((scheduleAddedAt + 45_000) / 60_000) * 60_000);
const scheduled = await journey("triggers", SCRIPTED, "A schedule trigger is added (checked at the end)", ["A failing script sends the card back, and Insights show where and why"], async () => {
  await trigger(checksFlow, async form => { await pick(form, "What starts cards", "schedule"); await type(form, "When", fast ? "every 5 minutes" : `daily ${fireAt.toISOString().slice(11, 16)}`); await type(form, "Card title", "Health check"); });
  if ((await page.locator("[data-trigger-row]", { hasText: "Health check" }).count()) === 0) throw new Error("the schedule trigger isn't listed");
});

await journey("triggers", SCRIPTED, "People: a mention reaches only the person mentioned, who then sees the card as theirs", ["A failing script sends the card back, and Insights show where and why"], async () => {
  await page.goto(`${base}/flows/${checksFlow}`); await page.waitForSelector("[data-zone]");
  const card = (await flowView(checksFlow)).cards.find(one => one.title === "Check the math module");
  await page.locator(`[data-card="${card.id}"]`).click();
  const box = page.locator('[data-flow-discussion] textarea[aria-label="Comment"]');
  await box.fill("Lint is failing on purpose here. @sa");
  await page.locator('[aria-label="People to mention"] button', { hasText: "sam" }).click();
  await box.fill(`${await box.inputValue()}can you take a look?`);
  await page.click('[data-flow-discussion] button:has-text("Comment")');
  await until("the comment", async () => (await flowView(checksFlow)).cards.find(one => one.id === card.id)?.comments.length === 1);
  const notes = rows("SELECT recipient, subject FROM notification WHERE kind = 'flow-card' ORDER BY id");
  if (!notes.some(one => one.recipient === "sam" && /mentioned you/.test(one.subject))) throw new Error(`no mention notification for sam: ${JSON.stringify(notes)}`);
  if (notes.some(one => one.recipient === "alex" && /mentioned you/.test(one.subject))) throw new Error("alex was pinged about their own comment");
  const sam = await signIn("sam", samPassword);
  const samView = await (await sam.page.request.get(`${base}/flows/${checksFlow}?format=json`)).json();
  const seen = samView.cards.find(one => one.id === card.id);
  if (!seen?.mine || !seen.watching) throw new Error(`sam doesn't see it as theirs: ${JSON.stringify({ mine: seen?.mine, watching: seen?.watching })}`);
  return { notifications: notes };
});

await journey("triggers", REAL_MODEL, "The lead explains where the flows break (real coding agent turn)", ["A failing script sends the card back, and Insights show where and why"], async () => {
  const { text } = await askLead("Where do my flows break? Keep it short.");
  if (!/lint/i.test(text)) throw new Error(`the answer doesn't mention the failing Lint step: ${text.slice(0, 400)}`);
  return { answer: text.slice(0, 400) };
});

await journey("triggers", SCRIPTED, "The schedule trigger makes its card on time", ["A schedule trigger is added (checked at the end)"], async () => {
  if (scheduled === null || scheduled === undefined) throw new Skip("this run didn't add the schedule trigger");
  // Real clock: it fires 45-105 s after it was added, so the wait runs to its firing plus a minute, never the release cap.
  const card = await until("the scheduled card", async () => (await flowView(checksFlow)).cards.find(one => one.title.startsWith("Health check")),
    fast ? { timeoutMs: 60_000, everyMs: 1000, seen: async () => `${new Date().toISOString()} ${JSON.stringify(rows("SELECT id, state, next_at, last_at, last_outcome, failures FROM flow_trigger WHERE kind = 'schedule'"))}` }
      : { timeoutMs: Math.max(30_000, fireAt.getTime() + 60_000 - Date.now()), everyMs: 5000, capped: false });
  if (fast) {
    // One card is the proof; pause the trigger so it makes no more.
    await page.goto(`${base}/flows/${checksFlow}`); await page.waitForSelector("[data-zone]");
    await page.click("[data-open-triggers]"); await page.waitForSelector("[data-flow-triggers]");
    await page.locator("[data-trigger-row]", { hasText: "Health check" }).first().locator('button:has-text("Pause")').click();
    await until("the schedule to pause", async () => (await flowView(checksFlow)).triggers.find(one => one.kind === "schedule")?.state === "paused", { timeoutMs: 15_000, everyMs: 500 });
  }
  return { title: card.title, seconds: Math.round((Date.now() - scheduleAddedAt) / 100) / 10 };
});

await w.finish(group === null ? "Flows end to end" : `Flows end to end: ${group}`);
