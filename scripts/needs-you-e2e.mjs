#!/usr/bin/env node
// Scripted only. Two isolated browser sessions read the same plan and the same decision.
import assert from "node:assert/strict";
import { assertNoHorizontalOverflow, option, saveShot, SCRIPTED, untilHydrated, watchHydration, world } from "./e2e-kit.mjs";
import { archiveTaskFamily, openStore } from "../dist/store.js";
import { setOwnerMode } from "../dist/owner-mode.js";
import { setPasswordless } from "../dist/passwordless.js";

if (option("--journeys", null) !== SCRIPTED) throw Error("Run with --journeys scripted");
if (!option("--output", null)) process.argv.push("--output", "evidence/needs-you");
const w = await world("needs-you");
await w.check("Answer and approve the same Needs you cards on two devices", [], async () => {
  const { base, auth, cli, page, repo, rows, until } = w;
  const who = auth[1];
  const store = openStore(w.db);
  try {
    // This throwaway installation has one owner using two devices.
    for (const person of Object.keys(w.passwords)) if (person !== who) assert.ok(store.revokeAccount(person, who, new Date()).ok);
    setOwnerMode(store, "secure", who, new Date());
    setPasswordless(store, false, who, new Date());
  } finally { store.close(); }

  const phone = await w.signIn(who, { width: 390, height: 844 }, "dark");
  const screens = [page, phone];
  const home = base + "/?view=needs-you";
  const id = "daily-balance";
  const link = home + "&task=" + id;
  const card = on => on.locator(`[data-card="${id}"]`);
  const shot = async (on, name) => {
    await assertNoHorizontalOverflow(on, name);
    await saveShot(on, "synthetic-" + name + (on === phone ? "-phone" : "-desktop"), w.out, null);
  };
  const forget = async on => {
    // Signing in counts as a password typed just now. Clear it on both, so each approval asks again.
    const { csrf } = await (await on.request.get(home + "&format=workspace", { headers: { accept: "application/json" } })).json();
    const cleared = await on.request.post(base + "/session/forget-password", { headers: { origin: base }, form: { csrf }, maxRedirects: 0 });
    assert.ok(cleared.status() < 400, "clearing the recent password returned " + cleared.status());
  };
  for (const on of screens) {
    await watchHydration(on);
    await on.goto(home);
    await untilHydrated(on);
    assert.equal(await card(on).count(), 0);
    await shot(on, "empty");
    await forget(on);
  }

  const confirm = async (on, password = w.passwords[who]) => {
    const field = on.getByLabel("Your password", { exact: true });
    await field.fill(password);
    await field.press("Enter");
  };
  for (const [on, task, before] of [[page, "export-dates", true], [phone, "export-times", false]]) {
    const title = before ? "Export billing dates" : "Export billing times";
    cli(["task", "add", title, "--id", task, "--repo", repo, ...auth]);
    cli(["task", "scope", task, "--goal", title, "--acceptance", "Include the billing period|check", ...auth]);
    await on.goto(home + "&task=" + task + "&confirm=plan");
    await on.locator(`[data-card="${task}"] [data-home-ready] [data-approval-mode="password"]`).click();
    const stop = () => {
      const tasks = openStore(w.db);
      try {
        assert.ok((before ? archiveTaskFamily(tasks, task, { by: who, byKind: "person", rule: null, reason: "Already exported" }, new Date())
          : tasks.cancelTask(task, new Date(), "No export needed")).ok);
      } finally { tasks.close(); }
    };
    if (before) stop();
    else await on.route(base + "/t/" + task + "/approve", async route => { stop(); await route.continue(); }, { times: 1 });
    await confirm(on);
    await on.locator("html[data-live] [data-work-said]", { hasText: title }).filter({ hasText: /no longer waits/i }).waitFor();
    assert.ok(!new URL(on.url()).searchParams.has("confirm"));
    assert.equal(await on.locator('input[type="password"]').count(), 0);
    await shot(on, task);
    await forget(on);
  }

  w.script(
    { role: "builder", when: [/daily.balance/i], times: 1, answer: { park: {
      question: "What should the summary show for an account with no entries?",
      recap: "The daily balance is printed on statements and exported for reconciliation. A blank value could mean that the statement has not arrived yet.",
      options: [
        { id: "zero", label: "Show zero", consequence: "An empty account has a numeric balance.", reversible: true },
        { id: "omit", label: "Discard the statement", consequence: "The empty statement cannot be recovered.", reversible: false },
      ], recommendation: "zero",
    } } },
    { role: "builder", when: [/daily.balance/i], answer: { files: {
      "src/math.js": "export const add = (a, b) => a + b;\nexport const balance = entries => entries.reduce(add, 0);\n",
      "test/balance.test.js": "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { balance } from '../src/math.js';\ntest('empty balance', () => assert.equal(balance([]), 0));\n",
    }, conclusion: "Added the daily balance and checked the empty statement." } },
  );
  cli(["task", "add", "Calculate the daily balance for statements, including days without transactions", "--id", id, "--repo", repo, ...auth]);
  cli(["task", "scope", id, "--goal", "Add a daily balance function in src/math.js and test it in test/balance.test.js.", "--acceptance", "Balance totals the entries|check", ...auth]);
  // A live Home that missed the other device's update. Only its initial read is in Fast mode.
  const stale = await page.context().newPage();
  await stale.route("**/live?*", route => route.fulfill({ status: 204 }));
  const fixture = openStore(w.db);
  try {
    setOwnerMode(fixture, "fast", who, new Date());
    await stale.goto(link);
    await card(stale).locator("[data-home-ready] [data-home-approve]").waitFor();
  } finally {
    setOwnerMode(fixture, "secure", who, new Date());
    fixture.close();
  }
  let version;
  const draft = "Check the monthly statement totals against the daily balances.";
  const composer = on => on.getByLabel("Plan, ask, build", { exact: true });
  for (const on of screens) {
    await on.goto(link);
    await card(on).locator("[data-home-confirm]").click();
    await untilHydrated(on);
    assert.equal(new URL(on.url()).pathname, "/");
    const plan = card(on);
    const approve = plan.locator('[data-home-ready] [data-approval-mode="password"]');
    await approve.waitFor();
    await plan.locator("[data-home-version] summary").click();
    const displayed = await plan.locator("[data-home-version] code").innerText();
    assert.match(displayed, /^[a-f0-9]{32,64}$/);
    version ??= displayed;
    assert.equal(displayed, version);
    await approve.scrollIntoViewIfNeeded();
    await shot(on, "plan");
    await composer(on).fill(draft);
    await approve.click();
    await on.getByLabel("Your password", { exact: true }).waitFor();
    await shot(on, "confirm");
  }
  await confirm(phone, "incorrect");
  await card(phone).locator('[data-home-said="refused"]', { hasText: /password/i }).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get("confirm"), "plan");
  const retry = card(phone).locator('[data-home-ready] [data-approval-mode="password"]');
  await retry.waitFor();
  await shot(phone, "refused");
  await retry.click();
  assert.equal(await phone.getByLabel("Your password", { exact: true }).inputValue(), "");

  // Both devices must mint before either writes. Hold the phone POST until the desktop wins.
  const action = base + "/t/" + id + "/approve";
  const release = Promise.withResolvers();
  await phone.route(action, async route => { await release.promise; await route.continue(); }, { times: 1 });
  const sent = phone.waitForRequest(action);
  const duplicate = phone.waitForResponse(action);
  try {
    await confirm(phone);
    await sent;
    const first = page.waitForResponse(action);
    await confirm(page);
    assert.equal((await first).status(), 200);
  } finally { release.resolve(); }
  assert.equal((await duplicate).status(), 409);
  const returned = async (on, words) => {
    await on.locator('html[data-live] [data-work-said]', { hasText: words }).filter({ hasText: /daily balance/i }).waitFor();
    const params = new URL(on.url()).searchParams;
    assert.equal(params.get("view"), "needs-you");
    assert.ok(!params.has("confirm") && !params.has("planVersion"));
    assert.equal(await on.locator('input[type="password"]').count(), 0);
    assert.equal(await composer(on).inputValue(), draft);
    await card(on).locator("[data-home-approval]").waitFor({ state: "detached" });
  };
  await returned(page, "Approved");
  await page.getByText("Approval version " + version.slice(0, 12)).waitFor();
  await returned(phone, /already approved/i);
  await shot(phone, "already-approved");

  const ask = await until("the daily balance question", () => rows(`SELECT d.id, d.run FROM decision d JOIN run r ON r.id=d.run
    JOIN task_ref t ON t.id=r.task_ref WHERE t.external_id='${id}' AND d.state='open'`)[0]);
  // The stale tab must fetch the replacement card itself, even without the live notification.
  await card(stale).locator("[data-home-approve]").click();
  await stale.locator("[data-work-said]", { hasText: /already approved/i }).waitFor();
  await card(stale).locator('input[value="omit"]').waitFor({ state: "attached" });
  await stale.close();
  for (const on of screens) {
    // The worker's new question arrives without a manual refresh after the password document.
    await card(on).locator('input[value="omit"]').waitFor({ state: "attached" });
  }

  // The reply is lost after switching cards. The old task was cancelled, the new question has a draft.
  const other = "statement-export";
  cli(["task", "add", "Export statement dates", "--id", other, "--repo", repo, ...auth]);
  cli(["task", "scope", other, "--goal", "Include the date on exported statements.", "--acceptance", "Each statement includes its date|check", ...auth]);
  await phone.goto(home + "&task=" + other + "&confirm=plan");
  await phone.locator(`[data-card="${other}"] [data-home-ready] [data-approval-mode="password"]`).click();
  const pending = base + "/t/" + other + "/approve";
  const drop = Promise.withResolvers();
  await phone.route(pending, async route => { await drop.promise; await route.abort(); }, { times: 1 });
  const posting = phone.waitForRequest(pending);
  const note = "Keep the zero in exports too.";
  try {
    await confirm(phone);
    await posting;
    await phone.keyboard.press("Escape");
    await phone.getByRole("button", { name: /^(Next|Previous) card$/, disabled: false }).click();
    await card(phone).getByLabel("Add a note").fill(note);
    const tasks = openStore(w.db);
    try { assert.ok(tasks.cancelTask(other, new Date(), "No export needed").ok); }
    finally { tasks.close(); }
  } finally { drop.resolve(); }
  await phone.locator("html[data-live] [data-work-said]", { hasText: /Export statement dates.*no longer waits/i }).waitFor();
  assert.equal(new URL(phone.url()).searchParams.get("task"), id);
  assert.equal(await card(phone).getByLabel("Add a note").inputValue(), note);
  await shot(phone, "other-card");
  const [textWidth, fieldWidth] = await composer(phone).evaluate(box => [box.clientWidth, box.closest(".k-composer-field").clientWidth]);
  assert.ok(fieldWidth > 0 && textWidth >= fieldWidth * 0.8, `Wrapped Home draft uses ${textWidth}px of the ${fieldWidth}px field`);
  for (const on of screens) {
    // Leave both reads still while the other device answers.
    await on.goto(link + "&confirm=plan");
    const panel = card(on);
    await panel.locator('input[value="omit"]').check();
    const send = panel.getByRole("button", { name: "Save & next" });
    assert.equal(await send.isDisabled(), true);
    await panel.getByRole("checkbox", { name: /can’t be undone/ }).check();
    assert.equal(await send.isEnabled(), true);
    await panel.locator('input[value="zero"]').check();
    await panel.getByLabel("Add a note").fill(on === phone ? note : "Keep the statement date.");
    await send.scrollIntoViewIfNeeded();
    await shot(on, "reply");
  }
  for (const on of [phone, page]) {
    await card(on).getByRole("button", { name: "Save & next" }).click();
    if (on === phone) {
      await on.locator("[data-work-said]", { hasText: "Answered" }).waitFor();
      await card(on).waitFor({ state: "detached" });
    } else {
      await card(on).getByText(/already answered/i).waitFor();
      assert.equal(await card(on).getByLabel("Add a note").inputValue(), "Keep the statement date.");
      await shot(on, "already-answered");
    }
    assert.equal(new URL(on.url()).pathname, "/");
  }
  assert.equal(rows(`SELECT note FROM decision WHERE id=${ask.id}`)[0].note, note);
  await until("the checked result", () => rows(`SELECT r.id FROM run r JOIN task_ref t ON t.id=r.task_ref
    WHERE t.external_id='${id}' AND r.id>${ask.run} AND r.outcome='built'`)[0]);
  for (const on of screens) {
    await on.goto(link);
    await card(on).locator("[data-work-open]").first().click();
    await on.locator('a[data-result-tab="changes"]').click();
    await on.locator('[data-result-view="changes"]').waitFor();
    await shot(on, "changes");
  }
  await phone.goto(link);
  const form = card(phone).locator("[data-work-send-back]");
  await form.locator("textarea").fill("Please cover a refund and a deposit on the same day.");
  await form.locator('button[type="submit"]').click();
  await until("a single revision", () => rows(`SELECT id FROM task_ref WHERE revision_of='${id}'`).length === 1);
}, { mode: SCRIPTED });
await w.finish();
