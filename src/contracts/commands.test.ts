import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { commandDescriptionSchema, type CommandDescription } from "./commands.js";

const directory = new URL("../../test/fixtures/engine-api/commands/", import.meta.url);
const fixture = (name: string): CommandDescription => JSON.parse(readFileSync(new URL(name, directory), "utf8"));
const review = fixture("commands.review.json");
const draft = fixture("commands.draft.json");

test.each(readdirSync(directory).filter(name => name.endsWith(".json")))("%s round trips without losing fields", name => {
  const input = fixture(name);
  const parsed = commandDescriptionSchema.parse(input);
  expect(JSON.parse(JSON.stringify(parsed))).toEqual(input);
});

test.each([
  { source: "flow", provenance: { label: "Daily report" } },
  { source: "integration", provenance: { label: "Mail" } },
  { v: 2 }, { id: "task.unknown" }, { owner: "task.act.approve" }, { symbol: "person.badge.key.fill" },
  { title: "Approve" }, { protected: undefined }, { next: "run" }, { background: true },
  { availability: { state: "hidden" } }, { availability: { state: "unavailable" } },
  { transports: [] }, { transports: ["other"] }, { args: [{ name: "role", type: "enum" }] },
  { args: [{ name: "budget", type: "amount", min: 10, max: 1 }] },
  { args: [...review.args, ...review.args] },
])("refuses an invalid description %j", change => {
  expect(commandDescriptionSchema.safeParse({ ...review, ...change }).success).toBe(false);
});

test.each([
  { id: "task.approve" }, { result: "act" }, { background: true }, { provenance: undefined },
  { id: "skill:progress", source: "skill", result: "message" },
])("refuses a contributed command outside its draft contract %j", change => {
  expect(commandDescriptionSchema.safeParse({ ...draft, ...change }).success).toBe(false);
});
