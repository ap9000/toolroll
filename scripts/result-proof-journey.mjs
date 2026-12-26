import { join } from "node:path";
import { watchHydration, untilHydrated, saveShot } from "./e2e-kit.mjs";
import { openStore } from "../dist/store.js";
import { storeEvidence } from "../dist/evidence.js";
import { checkScreenshotCapture } from "../dist/check-screenshots.js";

// Checks and screenshots for the selected build. The task journey goes on to
// inspect changes, complete the result and send feedback for a revision.
export async function inspectResultProof(w, phone, task, run) {
  const path = `/t/${encodeURIComponent(task)}`;
  const thread = `${w.base}${path}?tab=activity`;
  const target = `[data-result-proof="${run}"]`;
  const screens = [[w.page, "desktop"], [phone, "phone"]];
  for (const [on] of screens) {
    await watchHydration(on);
    await on.goto(thread);
    await untilHydrated(on);
    const empty = on.locator(`[data-task-thread] ${target}`);
    await empty.locator("summary").click();
    await empty.getByText("No screenshots saved").waitFor();
  }
  // Save a real screen of this synthetic task in the throwaway installation.
  const bytes = await w.page.screenshot();
  const store = openStore(w.db);
  const name = "synthetic-task-" + "subtraction-test-".repeat(4) + "result.png";
  const scout = "synthetic-cart-report";
  let shot, log, reportRun;
  try {
    const head = store.getRun(run).headRevision;
    log = store.artifactsFor(run).find(one => one.kind === "check-log").id;
    shot = storeEvidence(store, join(w.state, "evidence"), run, "screenshot", "task.png", bytes,
      checkScreenshotCapture("evidence/checks/" + name, head, "png"), new Date(), { captureStatus: "ok" });
    // A saved report can still be read after a referenced screenshot goes missing.
    const now = new Date();
    reportRun = store.transact(() => {
      store.createTask({ id: scout, title: "Synthetic report on cart totals", deliverable: "report" }, now);
      const taskRef = store.lookupRef(scout).id;
      store.placeTask(taskRef, w.repo);
      const id = store.startRun({ taskRef, role: "scout", runner: store.getRun(run).runner, leaseId: scout,
        branch: scout, worktree: join(w.root, scout), now,
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
      store.finishRun(id, { outcome: "built", reason: "report-delivered", committed: false, now });
      store.setTaskState(scout, "done", now);
      return id;
    });
    const report = { title: "Cart totals", summary: "The tax line rounds twice.", report: "Round tax once at checkout.",
      images: [{ file: "cart.png", caption: "Cart total", url: "https://shop.example/cart", artifact: shot, sha256: store.getArtifact(shot).sha256 }] };
    storeEvidence(store, join(w.state, "evidence"), reportRun, "report", "report.json", Buffer.from(JSON.stringify(report)), "scout report (validated)", now);
  } finally { store.close(); }

  for (const [on, size] of screens) {
    await on.goto(`${w.base}/t/${scout}?tab=activity`);
    await untilHydrated(on);
    const missing = on.locator(`[data-task-thread] [data-result-proof="${reportRun}"]`);
    await missing.locator("summary").click();
    await missing.getByText("Screenshots unavailable (1)").waitFor();
    if (await missing.locator("a").count()) throw Error("The report linked to another run’s screenshot");
    await missing.scrollIntoViewIfNeeded();
    await saveShot(on, `synthetic-missing-screen-${size}`, w.out, null);
    for (const place of ["queue", "thread"]) {
      await on.goto(place === "queue" ? `${w.base}/?view=needs-you&task=${encodeURIComponent(task)}` : thread);
      await untilHydrated(on);
      const proof = on.locator((place === "queue" ? "[data-work-panel] " : "[data-task-thread] ") + target).first();
      const toggle = proof.locator("summary");
      await toggle.waitFor();
      if (await proof.locator("details[open]").count()) throw Error("Evidence opened by itself");
      if (place === "thread") {
        await on.route(url => url.pathname === path + "/result" && url.searchParams.get("run") === String(run),
          route => route.fulfill({ status: 503 }), { times: 1 });
      }
      await toggle.focus();
      await toggle.press("Enter");
      if (place === "thread") await proof.getByRole("button", { name: "Retry" }).click();
      const file = id => proof.locator(`a[href="/r/${run}/evidence/${id}"]`).first();
      if (!(await file(log).innerText()).includes("Passed")) throw Error("The selected build has no passing check");
      if (!(await file(shot).innerText()).includes(name)) throw Error("Wrong screen");
      for (const id of [log, shot]) {
        const response = await on.request.get(new URL(await file(id).getAttribute("href"), w.base).href, { maxRedirects: 0 });
        if (!response.ok() || (id === shot ? !(await response.body()).equals(bytes) : !(await response.body()).length)) throw Error("Evidence could not be opened");
      }
      if (await proof.evaluate(el => el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth + 1)) throw Error("Evidence overflows");
      await toggle.scrollIntoViewIfNeeded();
      await file(shot).click({ trial: true });
      await saveShot(on, `synthetic-proof-${size}-${place}`, w.out, null);
      await toggle.click();
    }
  }
}
