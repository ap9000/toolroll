import { expect, test } from "vitest";
import { actionTable, requestTable } from "../test/lead-actions.js";
import { leadBench, T0 } from "../test/lead-bench.js";
import { aboutTask, leadRoute } from "./lead-policy.js";

actionTable(true);
requestTable();

test("the feedback selected for review stays on the card", () => {
  const { store, who } = leadBench();
  try {
    for (const selection of [{ notes: [7] }, { path: "index.ts" }, { line: 4 }, { image: { artifact: 12 } }]) {
      for (const read of [true, false]) expect(leadRoute(store, who, "review", { task: "ios", operation: "revise", ...selection },
        { read, local: true, words: "Send ios back" }, T0)).toEqual({ path: "card" });
    }
  } finally { store.close(); }
});

test("this task means the one named by the conversation", () => {
  const { store, who, thread, runs } = leadBench();
  try {
    store.setTaskState("ios", "done", T0);
    const route = (words: string) => leadRoute(store, who, "review", { task: "ios", operation: "revise", note: "Draft" },
      { thread, read: false, local: true, words }, T0);
    expect(route("Send this back").path).toBe("step");
    store.handle.prepare("UPDATE lead_thread SET scope_kind='task', scope_key='mac' WHERE id=?").run(thread);
    expect(route("Send it back").path).toBe("step");
    store.handle.prepare("UPDATE lead_thread SET scope_key='ios' WHERE id=?").run(thread);
    expect(route("Send it back")).toEqual({ path: "now", task: "ios", tool: "send_back", note: "Send it back" });
    const brief = store.saveArtifact({ run: runs["ios"]!, kind: "revision-brief", key: "brief", bytesOriginal: 1, bytesStored: 1,
      truncated: false, sha256: "b".repeat(64), capture: "fixture" }, T0);
    store.createTask({ id: "ios-v2", title: "List" }, T0);
    const ref = store.lookupRef("ios-v2")!.id;
    store.placeTask(ref, store.lookupRef("ios")!.repo!, {}, T0);
    store.markRevision(ref, "ios", brief);
    expect(store.taskFamilyOf("ios", who.repos, false)?.current.id).toBe("ios-v2");
    expect(aboutTask(store, thread, "ios-v2")).toBe(true);
    expect(aboutTask(store, thread, "mac")).toBe(false);
  } finally { store.close(); }
});
