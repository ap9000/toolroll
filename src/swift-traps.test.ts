import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";

/** `things[id]?.part = f(things[id])` opens `things` for writing before it reads the right side, and Swift ends the app. */
const WRITES_WHILE_READING = /(?:^|[\s{(;])(?:self\.)?([A-Za-z_]\w*)(?:\[[^\]]*\])?\?(?:\.\w+)+(?:\[[^\]]*\])? *[-+*/|&]?=(?!=)(.*)/;
const reads = (line: string) => {
  const [, name, right] = WRITES_WHILE_READING.exec(line) ?? [];
  return name !== undefined && new RegExp(`(?<![\\w.])(?:self\\.)?${name}\\b(?!:)`).test(right ?? "");
};

test("no Swift line reads the collection it is changing through an optional", () => {
  expect(reads("listings[project]?.phase = Self.failure(error, keeping: listings[project]?.value != nil)")).toBe(true);
  expect(reads("listings[project]?.phase = Self.failure(error, keeping: kept)")).toBe(false);
  expect(reads("guard threads[id]?.running == threads[other]?.running else { return }")).toBe(false);
  const root = join(import.meta.dirname, "..");
  const found = ["ios", "mac/Sources", "swift"].flatMap(folder => readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".swift") && !name.includes(".build"))
    .flatMap(name => readFileSync(join(root, folder, name), "utf8").split("\n").flatMap((line, at) => reads(line) ? [`${folder}/${name}:${at + 1}`] : [])));
  expect(found).toEqual([]);
});

/** iOS gets an async callback's answer on another thread, and ends the app when a tapped notification is answered there. */
const ANSWERS_LATE = /\bfunc (?:application|userNotificationCenter)\([^{]*\)\s*async\b/;

test("the iPhone app answers iOS about a notification itself, never through an async callback", () => {
  expect(ANSWERS_LATE.test("func userNotificationCenter(\n    _ center: UNUserNotificationCenter,\n    didReceive response: UNNotificationResponse\n) async {")).toBe(true);
  expect(ANSWERS_LATE.test("func userNotificationCenter(_ center: Center, withCompletionHandler done: @escaping () -> Void) {\n    Task { await other() }\n}")).toBe(false);
  const root = join(import.meta.dirname, "..", "ios");
  const found = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(name => name.endsWith(".swift") && !name.includes(".build") && ANSWERS_LATE.test(readFileSync(join(root, name), "utf8")));
  expect(found).toEqual([]);
});
