import { expect, test } from "vitest";
import { injection, viewFixture } from "../test/computer-view.js";
import { macSignal } from "./computer-use/view.js";
import { instanceSecret, peer } from "../test/computer-use.js";
import { stopView } from "./computer-use/stop.js";
import { reconcileComputerUse } from "./computer-use/service.js";

test.each(["human_input","secure_field","excluded_app","locked","sleep","focus_changed","heartbeat_lost","decision_open"] as const)(
  "outstanding AX and late replies are dropped through %s and handback", async cause => {
    const f = viewFixture(), target = await f.allow();
    const pending = f.call("ax_tree"), late = f.replies.at(-1)!;
    f.signal(cause);
    expect(JSON.stringify(await pending)).toContain("paused:" + cause);
    expect(f.ledger()).toContain("dropped_at_pause");
    const count = f.commands.length;
    expect(JSON.stringify(await f.call("screenshot"))).toContain("paused:" + cause);
    expect(JSON.stringify(await f.call("resume"))).toContain("unsupported_operation");
    expect(f.commands).toHaveLength(count);
    f.resume(target.grantId);
    expect(f.commands.at(-1)?.type).toBe("preview");
    f.reply({ type: "continued", target });
    const next = f.call("ax_tree");
    late({ type: "ax_tree", target, nodes: [{ role: "AXStaticText", value: injection, parent: null }] });
    f.reply({ type: "ax_tree", target, nodes: [] });
    expect(JSON.stringify(await next)).not.toContain(injection);
    expect(f.ledger()).toContain("handback");
  });

test("CU19: a card opening during a screenshot pauses the lease and blocks the next request", async () => {
  const f = viewFixture();
  await f.allow();
  const pending = f.call("screenshot");
  const id = f.store.saveDecision({ run: f.launch.runId, urgency: "blocking", question: "Continue?", recap: "Check the change.",
    options: [{ id: "cancel", label: "Cancel", reversible: false, consequence: "Stop" }], recommendation: "cancel" }, new Date());
  expect(f.store.answerDecision({ id, by: "alex", choice: "cancel", via: "web" }, new Date()).ok).toBe(true);
  for (const call of [pending, f.call("screenshot")]) expect(JSON.stringify(await call)).toContain("paused:decision_open");
  expect(f.commands.filter(c => c.type === "screenshot")).toHaveLength(1);
});

test("a restarted console restores only the paused window and waits for a person", async () => {
  const f = viewFixture(), target = await f.allow();
  reconcileComputerUse(f.store, instanceSecret, new Date(), true);
  macSignal(f.store, { type: "ready", uid: peer.uid, sessionId: peer.sessionId });
  expect(f.commands.at(-1)).toMatchObject({ type: "restore", target, reason: "lease_lost" });
  expect(JSON.stringify(await f.call("ax_tree"))).toContain("paused:lease_lost");
  f.resume(target.grantId);
  expect(f.commands.at(-1)?.type).toBe("preview");
  f.reply({ type: "continued", target });
  expect(f.commands.at(-1)?.type).toBe("active");
});

test("takeover requires a person to hand back, declining stops only computer use", async () => {
  const f = viewFixture(), target = await f.allow();
  await f.call("request_human_takeover", { reason: "Finish signing in" });
  expect(f.ledger()).toContain("takeover");
  f.resume(target.grantId);
  f.reply({ type: "cancel" });
  expect(f.store.stopOf(f.launch.runId)).toBeFalsy();
  expect(JSON.stringify(await f.call("ax_tree"))).toContain("launch_ended");
});

test("Stop revokes before the Mac acknowledges and refuses a late frame", async () => {
  const f = viewFixture(), target = await f.allow();
  const pending = f.call("screenshot");
  expect(stopView(f.store, target.launchId, "alex", () => false)).toBeNull();
  const status = stopView(f.store, target.launchId, "alex", () => true);
  expect(f.ledger()).toContain("dropped_after_stop");
  expect(JSON.stringify(await pending)).toContain("stopped");
  expect(JSON.stringify(await f.call("ax_tree"))).toContain("launch_ended");
  f.reply({ type: "stopped" });
  expect(await status).toBe("Computer control stopped");
});

test.each(["session_mismatch","user_switch","logout","permissions_changed","app_mismatch","window_gone","owner_changed","stop_all"] as const)(
  "%s ends authority permanently", async cause => {
    const f = viewFixture(), target = await f.allow();
    f.signal(cause);
    f.resume(target.grantId);
    expect(f.db.prepare("SELECT state FROM computer_use_grant").get()?.state).toBe("revoked");
    expect(f.commands.some(c => c.type === "preview")).toBe(false);
  });
