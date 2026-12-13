import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { selected, viewFixture } from "../test/computer-view.js";
import { instanceSecret } from "../test/computer-use.js";
import { reconcileComputerUse } from "./computer-use/service.js";
import { viewCall } from "./computer-use/view.js";
import { viewTools } from "./computer-use/wire.js";

test("CU5: the local picker is followed by one bound decision, never an agent window list", async () => {
  const f = viewFixture();
  expect(viewTools.map(t => t.name)).toEqual(["request_view","screenshot","ax_tree","request_human_takeover"]);
  expect(JSON.stringify(await f.call("list_windows"))).toContain("unsupported_operation");
  expect(f.commands).toEqual([]);
  const asked = f.pick();
  const card = f.store.getDecision(1)!;
  expect(card.options.map(o => o.label)).toEqual(["Cancel"]);
  expect(f.commands.map(c => c.type)).toEqual(["pick"]);
  expect(JSON.stringify(await f.call("screenshot"))).toContain("consent_required");
  const sheet = f.select();
  expect(sheet.window).not.toHaveProperty("title");
  expect(sheet.window.windowId).toBe(selected.windowId);
  expect(Object.keys(sheet.durations)).toEqual(["launch","15m"]);
  expect(sheet.notice).toContain("OpenAI");
  expect(f.db.prepare("SELECT * FROM computer_use_grant").get()).toBeUndefined();
  const start = Date.now();
  f.reply({ type: "allow", title: selected.title, decisionId: sheet.decisionId, duration: "15m" });
  expect(JSON.stringify(await asked)).toContain("screen-text");
  expect(f.store.getDecision(card.id)?.state).toBe("answered");
  const grant = f.db.prepare("SELECT * FROM computer_use_grant").get()!;
  expect(grant.expires_at).toBeGreaterThanOrEqual(start + 900000);
  expect(grant.expires_at).toBeLessThanOrEqual(Date.now() + 900000);
  expect(JSON.stringify([card, grant, f.ledger()])).not.toContain(selected.title);
});

test("a stale Mac answer or a web cancellation cannot grant View", async () => {
  for (const via of ["mac", "web", "sweep"]) {
    const f = viewFixture(), asked = f.pick(), sheet = f.select();
    const card = f.store.getDecision(1)!;
    if (via !== "mac") expect(f.store.answerDecision({ id: card.id, by: "alex", choice: card.options[0]!.id, via: "web" }, new Date()).ok).toBe(true);
    if (via === "sweep") reconcileComputerUse(f.store, instanceSecret, new Date());
    f.reply({ type: "allow", title: selected.title, decisionId: via === "mac" ? randomUUID() : sheet.decisionId, duration: "launch" });
    expect(await asked).toMatchObject({ content: [{ text: '{"granted":false}' }] });
    expect(f.db.prepare("SELECT * FROM computer_use_grant").get()).toBeUndefined();
  }
});

test("a missing credential and a stopped launch retain distinct HTTP refusals", async () => {
  const f = viewFixture(), read = { name: "screenshot", arguments: {} };
  expect(await viewCall(f.store, undefined, instanceSecret, read)).toMatchObject({ status: 401, body: { isError: true } });
  f.minted.close();
  expect(await viewCall(f.store, f.header, instanceSecret, read)).toMatchObject({ status: 403, body: { isError: true } });
  expect(f.commands).toHaveLength(0);
});
