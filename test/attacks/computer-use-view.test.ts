import { expect, test } from "vitest";
import { injection, png, viewFixture } from "../computer-view.js";
import { computerTools } from "../computer-tools.js";
import { logEvent } from "../../src/computer-use/retention.js";
import { refusedToolAction } from "../../src/tool-broker.js";

test("CU4: no observation or takeover without View reaches the Mac", async () => {
  const f = viewFixture();
  for (const name of ["screenshot", "ax_tree", "request_human_takeover"]) {
    expect(JSON.stringify(await f.call(name, name === "request_human_takeover" ? { reason: "Check" } : {}))).toContain("consent_required");
  }
  expect(f.commands).toHaveLength(0);
});

test("CU6: the agent and the responding app cannot substitute a second window", async () => {
  for (const source of ["agent", "app"]) {
    const f = viewFixture(), target = await f.allow();
    const request = f.call("ax_tree", source === "agent" ? { windowId: 9 } : {});
    if (source === "app") f.reply({ type: "ax_tree", target: { ...target, windowId: 9 }, nodes: [] });
    expect(JSON.stringify(await request)).toContain("window_mismatch");
    expect(f.db.prepare("SELECT state FROM computer_use_grant").get()?.state).toBe("revoked");
  }
});

test("a returned image and repeated screen text cannot be smuggled through extra log fields", async () => {
  const f = viewFixture(), target = await f.allow();
  const request = f.call("screenshot");
  f.reply({ type: "screenshot", target, png, ocr: injection, w: 1, h: 1 });
  const response = await request;
  expect(JSON.stringify(response)).toContain(png);
  const log = logEvent("codex", { type: "item.completed", item: { type: "mcp_tool_call", result: response }, copy: response });
  const saved = f.ledger() + JSON.stringify([log, f.store.getScope("t"), f.store.getDecision(1)]);
  expect(saved).not.toContain(png);
  expect(saved).not.toContain(injection);
  expect(saved).toContain('"hash"');
});

test("CU22: a direct write call is refused even when discovery is bypassed", async () => {
  const f = await computerTools();
  try {
    const tool = f.tools.find(t => t.spec.name === "figma-desktop");
    if (!tool || tool.kind === "builtin") throw Error("Missing external tool");
    const send = (name: string) => refusedToolAction({ method: "tools/call", id: 1, params: { name } }, tool.actions);
    expect(send("get_metadata")).toBeNull();
    for (const action of ["send_file","delete_design","get_metadata_write"]) expect(send(action)).toHaveProperty("error");
  } finally { f.cleanup(); }
});
