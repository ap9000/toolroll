import { readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createPage } from "../dist/pages.js";
import { ensureGlobalBoard } from "../dist/roadmap.js";
import { openStore } from "../dist/store.js";

// Synthetic project work in the Pages journey's throwaway world.
export function livePage(world, project) {
  const repo = realpathSync(world.repo);
  if (!repo.startsWith(realpathSync(world.root) + "/")) throw Error("Expected the isolated Pages project");
  const now = new Date();
  const slug = "receipt-delivery";
  const tasks = "[[live:tasks limit=8]]";
  const roadmap = "[[roadmap:board=global view=list]]";
  const taskId = i => "page-receipt-" + i;
  const made = createPage(repo, slug, { actor: "reader", rationale: "Follow delivery", now, taskIds: [taskId(1)],
    title: "Receipt delivery", body: "## Roadmap\n" + roadmap + "\n\n## Recent tasks\n" + tasks });
  if (!made.ok) throw Error(made.message);
  const dashboard = createPage(repo, "receipt-overview", { actor: "reader", rationale: "Review delivery", now,
    title: "Receipt overview", body: ["## Spending this month", "[[live:spend period=month limit=5]]",
      "## Pull request checks", "[[live:pr-ci limit=5]]", "## Memory", "[[live:memory limit=5]]",
      "## Roadmap", roadmap, "## Tasks", tasks, "## Delivery", "Email or print a receipt."].join("\n\n") });
  if (!dashboard.ok) throw Error(dashboard.message);
  const dashboardUrl = world.base + "/canvas/receipt-overview?project=" + project.id;
  const overview = tab => tab.locator('[data-canvas-pane="receipt-overview"]');
  const file = join(repo, "docs/pages", slug + ".md");
  const original = readFileSync(file, "utf8");
  const fixture = openStore(world.db);
  const db = fixture.handle;
  const titles = ["Collect examples", "Add tax lines", "Add shipping details", "Show order numbers",
    "Check totals", "Check the date on receipts sent to customers in a different time zone",
    "Round the discount", "Print a sample receipt", "Send a receipt"];
  const ids = titles.map((_, i) => taskId(i));
  titles.forEach((title, i) => {
    fixture.createTask({ id: ids[i], title }, now);
    fixture.placeTask(fixture.lookupRef(ids[i]).id, repo, {}, now);
  });
  ensureGlobalBoard(fixture, now);
  const item = db.prepare(`INSERT INTO roadmap_item(board_id,column_id,repo,title,position,created_via,content_provenance,actor_person,created_at,updated_at)
    VALUES('global','inbox',?,'Email receipts',1,'console','person','reader',?,?)`).run(repo, now.toISOString(), now.toISOString()).lastInsertRowid;
  const change = updated => {
    db.prepare("UPDATE task SET title=? WHERE id=?").run(updated ? "Email a PDF receipt" : titles.at(-1), ids.at(-1));
    db.prepare("UPDATE roadmap_item SET column_id=? WHERE id=?").run(updated ? "done" : "inbox", item);
  };
  const url = world.base + "/canvas/" + slug + "?project=" + project.id;
  const selection = address => address.pathname.endsWith("/pages/" + slug) && /^[0-5]/.test(address.searchParams.get("blocks"));
  const probe = address => address.pathname.endsWith("/pages/" + slug) && address.searchParams.get("blocks") === "capabilities";
  const panel = tab => tab.locator('[data-canvas-pane="' + slug + '"]');
  const checkRows = async (tab, updated, offline = false) => {
    const view = panel(tab);
    await view.locator('a[href="/t/' + ids.at(-1) + '"]').getByText(updated ? "Email a PDF receipt" : titles.at(-1)).waitFor();
    await view.locator(".cv-row", { hasText: "Email receipts" }).getByText(updated ? "Done" : "Inbox", { exact: true }).waitFor();
    if (await view.locator(".cv-row", { hasText: "Email receipts" }).textContent() !== "Email receipts " + (updated ? "Done" : "Inbox")) {
      throw Error("Roadmap title and status run together");
    }
    if (!offline) await view.getByText(/^Updated /).first().waitFor();
    await view.getByText("Showing the 8 most recent", { exact: true }).waitFor();
    if (await view.locator("a.cv-row").count() !== 8) throw Error("Expected eight recent tasks");
  };
  return {
    async read(tab, capture) {
      change(false);
      await tab.goto(dashboardUrl);
      const list = overview(tab);
      for (const i of [0, 1, 2, 3, 4]) {
        const block = list.locator('[data-block="' + i + '"]');
        await block.scrollIntoViewIfNeeded();
        await block.getByRole("button", { name: "Refresh" }).waitFor();
        if (i === 0 || i === 4) await capture("dashboard-" + i);
      }
      await list.getByText("Email receipts", { exact: true }).waitFor();
      await list.getByText(titles.at(-1), { exact: true }).waitFor();
      const more = list.getByRole("button", { name: "More", exact: true });
      await more.click();
      await capture("export");
      const download = tab.waitForEvent("download");
      await tab.getByText("Save HTML", { exact: true }).click();
      const html = readFileSync(await (await download).path(), "utf8");
      const checkCopy = text => {
        if (!text.includes("Live data is not included.") || !text.includes("Email or print a receipt.") ||
            text.includes("Email receipts") || text.includes(titles.at(-1)) || /\[\[(?:live|roadmap):/.test(text)) {
          throw Error("Export included live data or lost saved text");
        }
      };
      checkCopy(html);
      await more.click();
      const popup = tab.waitForEvent("popup");
      await tab.getByText("Print or save PDF", { exact: true }).click();
      const print = await popup;
      try {
        await print.locator("article").waitFor();
        checkCopy(await print.locator("body").innerText());
        await print.emulateMedia({ media: "print" });
        if (await print.locator("body").evaluate(node => node.scrollWidth > node.clientWidth + 1)) throw Error("Print overflow");
      } finally { await print.close(); }
      let release;
      const ready = new Promise(resolve => { release = resolve; });
      await tab.route(probe, async route => { await ready; await route.continue(); }, { times: 1 });
      const view = panel(tab);
      const refresh = view.getByRole("button", { name: "Refresh", exact: true }).first();
      try {
        await tab.goto(url, { waitUntil: "domcontentloaded" });
        await view.getByLabel("Loading", { exact: true }).first().waitFor();
        await capture("live-loading");
      } finally { release(); }
      await checkRows(tab, false);
      await capture("live-rows");
      const size = await refresh.boundingBox();
      if (!size || size.width < 44 || size.height < 44) throw Error("Small Refresh target");
      change(true);
      await refresh.focus();
      await tab.keyboard.press("Enter");
      await checkRows(tab, true);
      await capture("live-updated");
      await tab.route(selection, route => route.abort("internetdisconnected"), { times: 1 });
      await refresh.click();
      await view.getByText(/Couldn't refresh. Showing/).first().waitFor();
      await checkRows(tab, true, true);
      await capture("live-offline");
      await refresh.click();
      await view.getByText(/Couldn't refresh. Showing/).first().waitFor({ state: "hidden" });
      const task = view.locator("a.cv-row", { hasText: /Add tax lines/ });
      await task.scrollIntoViewIfNeeded();
      await task.focus();
      const offset = () => view.locator(".cv-body").evaluate(node => node.scrollTop);
      const top = await offset();
      await capture("live-truncated");
      await tab.keyboard.press("Enter");
      await tab.waitForURL(address => address.pathname === "/t/" + ids[1]);
      await tab.locator("[data-task-page]").waitFor();
      await tab.goBack();
      await task.waitFor();
      await capture("live-back");
      if (Math.abs(await offset() - top) > 1) throw Error("Lost the Page scroll position");
      const simulate = state => tab.route(selection, async route => {
        const response = await route.fetch();
        const data = await response.json();
        for (const block of data.blocks) Object.assign(block, { state, rows: [], truncated: false });
        await route.fulfill({ response, json: { ...data, truncated: false } });
      }, { times: 1 });
      await simulate("unavailable");
      await tab.reload();
      await view.getByText("These tasks can't be shown right now.").waitFor();
      await capture("live-unavailable");
      await simulate("ok");
      await view.getByRole("button", { name: "Try again" }).first().click();
      await view.getByText("Nothing on the Roadmap yet.").waitFor();
      await view.getByText("No recent tasks in this project.").waitFor();
      await capture("live-empty");
      await refresh.click();
      await checkRows(tab, true);
      await view.getByRole("button", { name: "Edit", exact: true }).click();
      const body = await view.getByLabel("Markdown", { exact: true }).inputValue();
      if (!body.includes(tasks) || !body.includes(roadmap)) throw Error("Editor lost the source");
      await capture("live-source");
      await tab.route(probe, route => route.fulfill({ json: {} }), { times: 1 });
      await tab.goto(url);
      await view.getByText(tasks, { exact: true }).waitFor();
      await view.getByText(roadmap, { exact: true }).waitFor();
      await capture("live-older");
      for (const request of [probe, selection]) {
        await tab.route(request, route => route.fulfill({ status: 404, json: {} }), { times: 1 });
        await tab.reload();
        await view.getByText(tasks, { exact: true }).waitFor();
        await view.getByText(roadmap, { exact: true }).waitFor();
      }
      await tab.goto(world.base + "/t/" + ids[1]);
      await tab.locator('[data-canvas-card="' + slug + '"] .cv-open').click();
      await task.click();
      await view.waitFor({ state: "hidden" });
      await tab.goBack();
      await task.waitFor();
      await capture("live-attached-back");
      await tab.goBack();
      await view.waitFor({ state: "hidden" });
      if (readFileSync(file, "utf8") !== original) throw Error("Refresh changed the saved Page");
    },
    async viewer(tab) {
      await tab.goto(dashboardUrl);
      const spending = overview(tab).locator('[data-block="0"]');
      await spending.getByText("Only operators can see spending.", { exact: true }).waitFor();
      if (await spending.locator(".cv-row, button").count()) throw Error("Spending visible to a viewer");
      await tab.goto(url);
      await checkRows(tab, true);
      if (await panel(tab).getByRole("button", { name: "Edit", exact: true }).count()) throw Error("Reader offered Edit");
    },
    close() {
      try {
        db.prepare("DELETE FROM roadmap_item WHERE id=?").run(item);
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
        // Every row the console kept about these tasks goes first (its reads and visits point at them).
        const pointing = tables.flatMap(table => db.prepare("SELECT \"table\" AS parent, \"from\" AS field FROM pragma_foreign_key_list(?)").all(table)
          .filter(key => key.parent === "task_ref").map(key => [table, key.field]));
        for (const id of ids) {
          for (const [table, field] of pointing) {
            db.prepare(`DELETE FROM "${table}" WHERE "${field}" IN (SELECT id FROM task_ref WHERE backend='built-in' AND external_id=?)`).run(id);
          }
          db.prepare("DELETE FROM task_ref WHERE backend='built-in' AND external_id=?").run(id);
          db.prepare("DELETE FROM task WHERE id=?").run(id);
        }
      } finally { fixture.close(); rmSync(file, { force: true }); rmSync(join(repo, dashboard.page.path), { force: true }); }
    },
  };
}
