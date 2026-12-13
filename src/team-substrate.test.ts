/** Leads and shared threads use the existing team records, runtime and authenticated routes. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { applyRoomInbound, teamCommand } from "./chat-rooms.js";
import { DEPRECATED_PAGE } from "./deprecations.js";
import { matchRoute } from "./server/route-table.js";
import { openStore } from "./store.js";
import { teamChatAuthorization } from "./team-chat-authorization.js";
import { TEAM_OPERATIONS, teamScopeAllows } from "./team-contract.js";
import { handleTeamHttp } from "./team-http.js";
import { TeamLeads } from "./team-leads.js";
import { createTeamRuntime } from "./team-runtime.js";
import { deliverTeamUpdates, startTeamUpdates } from "./team-updates.js";

const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");

test("a new store has the lead, membership, thread and delivery tables", () => {
  const store = openStore(":memory:");
  try {
    const tables = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    expect(tables.map(row => row["name"])).toEqual(expect.arrayContaining([
      "team_lead", "team_lead_member", "team_lead_project", "team_conversation", "team_participant",
      "team_message", "team_event", "team_follow", "team_read", "team_request", "team_task_owner", "team_mate_session",
    ]));
  } finally { store.close(); }
});

test("migrations never drop team tables, even if they would recreate them", () => {
  for (const file of readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })) {
    if (file.endsWith(".test.ts") || !/\.(?:ts|sql)$/.test(file)) continue;
    expect(source(file), file).not.toMatch(/\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:main\.)?["'`[]?team_/i);
  }
});

test("the lead runtime, updates, authorization, HTTP and chat app entry points stay available", () => {
  for (const [name, entry] of Object.entries({
    TeamLeads, createTeamRuntime, startTeamUpdates, deliverTeamUpdates, handleTeamHttp,
    teamChatAuthorization, teamScopeAllows, teamCommand, applyRoomInbound,
  })) expect(entry, name).toBeTypeOf("function");
  expect(TEAM_OPERATIONS).toEqual(expect.arrayContaining(["list", "show", "create-lead", "create-conversation", "member", "send"]));
});

test("shared threads are active in the console, API, help and guides", () => {
  expect(DEPRECATED_PAGE).not.toHaveProperty("team");
  for (const file of [
    "team-leads.ts", "team-runtime.ts", "team-http.ts", "chat-rooms.ts",
    "server/chat.ts", "server/remote.ts", "browser/team-chat.tsx", "connect-cli.ts", "telegram-status.ts",
    "../docs/team-leads.md", "../docs/team-server.md", "../docs/guide/chat-and-phone.md",
  ]) expect(source(file), file).not.toMatch(/DEPRECATED_PAGE\.team|deprecat(?:ed|ion)|removed in the next minor release/i);
});

test("the chat page and both remote-only team endpoints stay registered", () => {
  expect(matchRoute("GET", "/chat", "console")?.id).toBe("chat.page");
  for (const [method, id] of [["GET", "edge.team-read"], ["POST", "edge.team-send"]] as const) {
    expect(matchRoute(method, "/api/team", "edge")).toMatchObject({ id, domain: "remote", local: "deny", proof: "adapter" });
  }
});
