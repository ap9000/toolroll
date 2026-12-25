import { expect, test } from "vitest";
import { readPageBlocks } from "../../src/page-blocks.js";
import { resolvePageDataBinding } from "../../src/pages.js";
import { openStore } from "../../src/store.js";

test("losing operator access after reading Spend removes the rows and their count, even via the raw Page source", async () => {
  const store = openStore(":memory:"), db = store.handle;
  const now = new Date("2026-12-01T12:00:00.000Z"), repo = "/project", person = "reader";
  try {
    store.saveApprover(person, "unused", now);
    store.upsertProject(repo, "Receipts", now);
    store.createTask({ id: "receipt", title: "Receipt" }, now);
    const ref = store.lookupRef("receipt")!.id;
    store.placeTask(ref, repo, {}, now);
    for (const lease of ["first", "second"]) {
      const run = db.prepare("INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at) VALUES(?,?,'r','b','w',?)")
        .run(ref, lease, now.toISOString()).lastInsertRowid;
      db.prepare("INSERT INTO run_spend(run,microusd,source,billing,priced_at) VALUES(?,1234567,'reported','api-key',?)")
        .run(run, now.toISOString());
    }
    const read = (check: () => boolean) => readPageBlocks(store, repo, "[[live:spend period=month limit=1]]",
      { slug: "work", project: "a".repeat(64), digest: "b".repeat(64), blocks: "dashboard:0" }, now, undefined, person, check);
    expect(await read(() => true)).toMatchObject({ blocks: [{ rows: [{ status: "$1.234567" }], truncated: true }] });
    const result = await read(() => {
      db.prepare("UPDATE approver SET projects_json=? WHERE name=?").run(JSON.stringify([repo]), person);
      return store.accountCanAccess(person, repo);
    });
    expect(result).toMatchObject({ truncated: false, blocks: [{ restricted: true, rows: [], truncated: false }] });
    expect(resolvePageDataBinding(store, { source: "spend_tokens" }, { repos: null, includeUnscoped: true, person, now }))
      .toMatchObject({ ok: false, status: 403 });
  } finally { store.close(); }
});
