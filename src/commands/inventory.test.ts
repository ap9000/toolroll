import { existsSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { COMMAND_TITLES, PROTECTED_COMMANDS, commandDescriptionSchema, type CommandDescription } from "../contracts/commands.js";
import { REMOTE_TUI_COMMANDS } from "../contracts/terminal-connection.js";
import { contractRow } from "../remote-command.js";
import { matchRoute, ROUTES } from "../server/route-table.js";
import { REMOTE_TUI_READ_ROUTES } from "../terminal-connection.js";
import { COMMAND_INVENTORY, PLANNED_SHORTCUTS } from "./inventory.js";

const sectionTwo = `
nav.home nav.library nav.chat nav.agents nav.settings nav.open nav.find nav.activity nav.back nav.forward
nav.new-window task.new task.approve task.send-back task.complete task.stop task.resume task.pause task.retry
task.plan task.steer task.run-checks task.run-full-checks task.land task.release release.review
release.approve release.continue task.hold task.unhold task.cancel task.handoff task.assign task.ask-approval
task.diff task.log task.cost task.move-to-roadmap roadmap.new roadmap.promote roadmap.filter roadmap.layout
agent.set model.set lead.provider agent.sign-in fleet.show flow.run flow.pause flow.resume chat.status
chat.next chat.summary chat.risks chat.ask chat.new-thread chat.direct chat.page chat.task-from-message
chat.attach lib.new-page lib.new-deck lib.share lib.comment lib.suggest lib.accept lib.reject lib.refresh
lib.freeze lib.history lib.present lib.export canvas.capture canvas.pin canvas.compare file.open file.reveal
file.open-in-editor file.upload term.open term.flip term.drawer term.release term.stop-all
integration.connect integration.disconnect integration.status browser.open browser.takeover
computer.permissions computer.stop theme.set appearance.accent appearance.density notify.set spend.show
spend.budget update.check update.apply password.forget people.invite people.revoke presence.follow
computer.switch help.keys help.commands help.whats-new help.feedback
`.trim().split(/\s+/).sort();

test("every v2 section 2 command has a vocabulary title and an owner with transport decisions or a named plan", () => {
  expect(Object.keys(COMMAND_TITLES).sort()).toEqual(sectionTwo);
  expect(Object.keys(COMMAND_INVENTORY).sort()).toEqual(sectionTwo);
  for (const [id, entry] of Object.entries(COMMAND_INVENTORY)) {
    if (entry.status === "planned") {
      expect(entry.plan.trim(), id).not.toBe("");
      expect(entry, id).not.toHaveProperty("owner");
      expect(entry, id).not.toHaveProperty("adapters");
      continue;
    }
    expect(entry.owner.trim(), id).not.toBe("");
    expect(entry.availability.trim(), id).not.toBe("");
    const { adapters } = entry;
    expect(Object.keys(adapters).sort(), id).toEqual(["/", "ios", "mac-local", "mac-remote", "tui-local", "tui-remote", "web-local"]);
    expect(Object.values(adapters), id).not.toContain(undefined);
    const slash = adapters["/"];
    if (slash !== "not-offered") {
      expect(slash.aliases.length, id).toBeGreaterThan(0);
      for (const alias of slash.aliases) expect(alias, id).toMatch(/^\/\S/);
      if (Object.hasOwn(PROTECTED_COMMANDS, id)) expect(["open", "card"], id).toContain(slash.mode);
    }
    if (entry.minimum.kind === "client") {
      expect(existsSync(entry.owner.split("#")[0]!), id).toBe(true);
      expect(Object.values(adapters).some(a => typeof a === "object" && "kind" in a && a.kind === "client"), id).toBe(true);
    }
  }
  expect(Object.values(PLANNED_SHORTCUTS).flat().sort()).toEqual([
    "/lead", "/lead new", "/lead edit", "/lead pause", "/lead resume", "/lead archive", "/lead budget", "/lead writes",
    "/leads pause-all", "/wake", "/assign-to-lead", "@lead-name", "/aside", "/mute", "/unmute", "/stop", "/rule",
    "/react", "/reply", "/tray", "/handover",
  ].sort());
});

function checkAdmission(id: string, minimum: CommandDescription["minimum"]) {
  const row = ROUTES.find(one => one.id === id);
  if (!row || minimum.kind !== "route") throw new Error(`Missing admission for ${id}`);
  expect(matchRoute(row.method, row.sample, row.stage), id).toBe(row);
  expect(row.retired, id).not.toBe(true);
  const scopes = ["none", "read", "act", "step-up"];
  expect(scopes.indexOf(minimum.scope), id).toBeGreaterThanOrEqual(scopes.indexOf(row.scope));
  for (const field of ["role", "roleBrowser", "callers", "viewer", "freshness", "project", "limited",
    "needsProject", "local", "localAct", "proof"] as const) {
    expect(minimum[field], id + " " + field).toEqual(row[field]);
  }
  return row;
}

test("local and enrolled adapters retain the matched route's admission and any stronger operation scope", () => {
  for (const [id, entry] of Object.entries(COMMAND_INVENTORY)) {
    if (entry.status === "planned") continue;
    const { owner, minimum, adapters } = entry;
    if (minimum.kind === "route") {
      const row = checkAdmission(owner, minimum);
      for (const key of ["web-local", "mac-local", "tui-local"] as const) {
        if (adapters[key] === "cookie" || adapters[key] === "socket") expect(row.callers, id).toContain("cookie");
      }
    }
    for (const key of ["mac-remote", "tui-remote"] as const) {
      const via = adapters[key];
      if (typeof via === "string" || via.kind === "client") continue;
      const row = checkAdmission(via.kind === "cli" ? "edge.cli" : via.route, via.minimum);
      expect(row.callers, id).toContain("bearer");
      if (via.kind === "read") {
        expect(REMOTE_TUI_READ_ROUTES.has(row.id), id).toBe(true);
        expect(row.method, id).toBe("GET");
      } else if (via.kind === "cli") {
        expect(REMOTE_TUI_COMMANDS, id).toContain(via.command);
        expect(contractRow(via.command.split(" ")), id).toMatchObject({ invocation: via.command, mode: "yes" });
        expect(via.minimum.scope, id).toBe("act");
      } else {
        expect(["edge.approval-ping", "edge.task-handoff-person"], id).toContain(row.id);
        expect(row.id, id).toBe(owner);
      }
    }
  }
  expect(COMMAND_INVENTORY["chat.new-thread"]).toMatchObject({ owner: "edge.team-send", minimum: { scope: "act" } });
});

test("distinct execution and review owners keep their own admission", () => {
  const owners = {
    "task.approve": "task.act.approve", "task.complete": "task.act.complete", "task.stop": "task.act.stop",
    "task.resume": "task.act.resume", "task.pause": "task.act.pause", "task.move-to-roadmap": "task.act.move-to-roadmap",
    "task.release": "release.start", "release.review": "task.release", "release.approve": "task.act.approve",
    "release.continue": "task.release.go-on", "task.handoff": "engine.tasks.handoff", "task.assign": "edge.task-handoff-person",
    "task.ask-approval": "edge.approval-ping", "term.open": "term.start", "model.set": "settings.models-agent",
    "agent.set": "settings.models-agent", "agent.sign-in": "term.agent-sign-in", "password.forget": "session.forget-password",
  } as const;
  for (const [id, owner] of Object.entries(owners)) {
    expect(COMMAND_INVENTORY[id as keyof typeof owners], id).toMatchObject({ status: "owned", owner, minimum: { kind: "route" } });
  }
  expect(COMMAND_INVENTORY["task.approve"]).toMatchObject({ adapters: { "tui-remote": "open-in-browser", "mac-remote": "open-in-browser" } });
  for (const id of ["task.stop", "task.resume"] as const) {
    expect(COMMAND_INVENTORY[id], "The remote protocol cannot carry --run").toMatchObject({
      adapters: { "mac-remote": "open-in-browser", "tui-remote": "open-in-browser" },
    });
  }
  expect(COMMAND_INVENTORY["task.steer"]).toMatchObject({ adapters: { "tui-remote": { kind: "cli", command: "task steer" } } });
  expect(COMMAND_INVENTORY["release.approve"]).toMatchObject({ adapters: { ios: { method: "release.approve", minimum: { passkey: "live" } } } });
});

test.each(["review", "browser", "unavailable", "phone"])("the %s fixture has its owner's minimum", name => {
  const file = new URL(`../../test/fixtures/engine-api/commands/commands.${name}.json`, import.meta.url);
  const value = commandDescriptionSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  const entry = COMMAND_INVENTORY[value.id as keyof typeof COMMAND_INVENTORY];
  if (entry.status !== "owned") throw new Error(value.id);
  for (const transport of value.transports) {
    const adapter = entry.adapters[transport];
    expect(adapter, name).not.toBe("not-offered");
    expect(adapter === "open-in-browser", name).toBe(value.availability.state === "open-in-browser");
    const minimum = typeof adapter === "object" && "minimum" in adapter ? adapter.minimum : entry.minimum;
    expect(value.minimum).toEqual(minimum);
  }
});
