import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { brokenIn, night, readTests, sideOf, summary } from "../scripts/phone-journeys.mjs";
import { Machine } from "../scripts/ready.mjs";
import { gitIn } from "../test/release-check-fixture.js";

const SCREEN = "ios/ToolrollCompanion/Inbox.swift", JOURNEY = "ios/ToolrollCompanionUITests/InboxJourney.swift";
/** Stands in for the Simulator: testRow needs the screen, testDeck needs the journey, testLuck needs to be alone. */
const RUNNER = `#!/bin/bash
echo "$(cat title) $*" >> "$RAN"
if [ -f "$SLOW" ]; then rm "$SLOW"; mkfifo "$SLOW.pipe"; touch "$BUSY"; exec cat "$SLOW.pipe"; fi
for out; do :; done
mkdir -p "$out/shard0" "$out/shard1"
say() { echo "Test Case '-[ToolrollCompanionUITests.InboxJourney $1]' $2 (1.0 seconds)." >> "$out/shard0/xcodebuild.log"; }
all="$*"; alone=1; [[ "$all" == *ToolrollCompanionUITests/* ]] || alone=0
wanted() { [ $alone = 0 ] || [[ "$all " == *"/$1 "* ]]; }
fail() { echo "/x/InboxJourney.swift:7: error: -[ToolrollCompanionUITests.InboxJourney $1] : failed - $2" >> "$out/shard0/xcodebuild.log"; say "$1" failed; }
wanted testRow && { grep -q broken ${SCREEN} && fail testRow "the row never appeared" || say testRow passed; }
wanted testDeck && { grep -q broken ${JOURNEY} && fail testDeck "no deck" || say testDeck passed; }
wanted testLuck && { [ $alone = 0 ] && fail testLuck "a card was in the way" || say testLuck passed; }
exit 0
`;

function world() {
  const dir = mkdtempSync(join(tmpdir(), "phone-night-")), repo = join(dir, "repo");
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(repo);
  gitIn(repo, "init", "-q", "-b", "main");
  const commit = (title: string, files: Record<string, string>) => {
    for (const [path, text] of Object.entries({ title, ...files })) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); }
    chmodSync(join(repo, "ios/scripts/run-ui-journeys.sh"), 0o755);
    gitIn(repo, "add", ".");
    gitIn(repo, "commit", "-qm", title);
    return gitIn(repo, "rev-parse", "HEAD");
  };
  const lock = { name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" } } };
  const first = commit("first", {
    "ios/scripts/run-ui-journeys.sh": RUNNER, [SCREEN]: "fine", [JOURNEY]: "fine", "package-lock.json": JSON.stringify(lock), "builds.mjs": "",
    "package.json": JSON.stringify({ name: "x", version: "1.0.0", scripts: { "build:dist": "node builds.mjs" } }),
    "scripts/engine-build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nconst dir = `dist/engine/${process.platform}-${process.arch}`;\nmkdirSync(dir, { recursive: true });\nwriteFileSync(`${dir}/toolroll-engine`, "x");\n',
  });
  gitIn(repo, "tag", "v1.0.0");
  const file = (name: string) => join(dir, name);
  const machine = new Machine({ name: "one", folder: join(dir, "machine"), workers: 1, sideBySide: 2, path: [], env: { RAN: file("ran"), SLOW: file("slow"), BUSY: file("busy") }, iphone: "SIM" });
  writeFileSync(join(repo, ".git/hooks/toolroll-build-copies"), machine.repository() + "\n");
  const go = async (more: object = {}) => {
    const log: string[] = [];
    // Whoever needed the machine is done as soon as the night says it waits.
    const results = await night({ root: repo, machine, ref: "main", until: Infinity, busy: () => Promise.resolve(existsSync(file("busy")) ? "GitHub runs a job on it" : null), wait: 30, log: line => { log.push(line); if (/Waiting|Starting over/.test(line)) rmSync(file("busy"), { force: true }); }, ...more });
    return { results, log };
  };
  return { repo, commit, first, go, file };
}

test("each journey that fails at night gets the commit that broke it, past one that doesn't build", async () => {
  const { commit, go } = world();
  commit("Rename a helper", { "src/a.ts": "1" });
  const row = commit("New row", { [SCREEN]: "broken" });
  commit("A build that fails", { "builds.mjs": "process.exit(1)" });
  const deck = commit("Rewrite the deck's journey", { [JOURNEY]: "broken" });
  commit("Repair the build", { "builds.mjs": "" });
  const head = commit("Docs", { "README.md": "x" }), state: Record<string, string> = {}, { results } = await go({ state });
  expect(results.tests).toEqual({ testRow: false, testDeck: false, testLuck: false });
  expect(results.failed).toMatchObject([
    { test: "testRow", why: "the row never appeared", alone: "fails", since: [{ sha: row, title: "New row", side: "the app, not the journeys" }] },
    // The two before the repair can't be built, so all three are named, never one by guess.
    { test: "testDeck", alone: "fails", since: [{ title: "A build that fails" }, { sha: deck, side: "the journeys, not the app" }, { title: "Repair the build" }] },
    { test: "testLuck", alone: "passes" },
  ]);
  expect(state).toEqual({});
  const text = summary(results);
  expect(text).toContain(`main at ${head.slice(0, 9)}: 0 passed, 3 failed.`);
  expect(text).toContain(`Since ${row.slice(0, 9)} “New row”, which changed the app, not the journeys.`);
  expect(text).toContain("It passes without the others");
}, 60_000);

test("the search starts at the last commit a journey passed on, and says when none is known", async () => {
  const { repo, commit, first, go, file } = world();
  commit("Old break", { [SCREEN]: "broken" });
  gitIn(repo, "tag", "v1.1.0");
  commit("Later", { "README.md": "x" });
  expect((await go()).results.failed.find(one => one.test === "testRow")).toMatchObject({ before: "v1.1.0" });
  rmSync(file("ran"));
  expect((await go({ state: { testRow: first } })).results.failed.find(one => one.test === "testRow")).toMatchObject({ since: [{ title: "Old break" }] });
  // The commit it passed on isn't run again, and only this journey runs on the older ones.
  const ran = readFileSync(file("ran"), "utf8").trim().split("\n");
  expect(ran.filter(line => line.startsWith("first "))).toEqual([]);
  expect(ran.filter(line => line.startsWith("Old break "))).toEqual([expect.stringMatching(/ SIM ToolrollCompanionUITests\/InboxJourney\/testRow --out /)]);
}, 60_000);

test("it waits for a GitHub job, stops at once when one starts, and leaves its results when the night is over", async () => {
  const { go, file } = world();
  writeFileSync(file("busy"), "");
  writeFileSync(file("slow"), "");
  const { results, log } = await go();
  expect(log.filter(line => /Waiting|Starting over/.test(line))).toEqual(["Waiting for one: GitHub runs a job on it.", "Stopped on one: GitHub runs a job on it. Starting over when it's free."]);
  expect(Object.keys(results.tests)).toHaveLength(3);
  // Nothing of the stopped run is left there.
  expect(existsSync(file("busy"))).toBe(false);
  writeFileSync(file("busy"), "");
  let clock = 0;
  const saved: string[] = [], late = await go({ until: 3, now: () => clock++, log: () => {}, save: (one: Parameters<typeof summary>[0]) => { saved.push(summary(one)); } });
  expect(late.results.tests).toEqual({});
  expect(saved.at(-1)).toContain("Not run: the machine wasn't free in time.");
}, 60_000);

test("the search ends at one commit, or at as few as can be told", async () => {
  const commits = ["a", "b", "c", "d", "e", "f"], from = (bad: string, silent = "") => brokenIn(commits, (one: string) => Promise.resolve(silent.includes(one) ? null : one >= bad));
  for (const bad of commits) expect(await from(bad)).toEqual([bad]);
  expect(await from("d", "cd")).toEqual(["c", "d", "e"]);
  expect(await from("a", "abcde")).toEqual(commits);
});

test("a run's answers are read from every shard, and a commit's side from its files", () => {
  const line = (name: string, how: string) => `Test Case '-[ToolrollCompanionUITests.InboxJourney ${name}]' ${how} (3.1 seconds).`;
  const text = [line("testPair", "passed"), "/a/B.swift:9: error: -[ToolrollCompanionUITests.InboxJourney testRow] : failed - gone", line("testRow", "failed"), line("testPair", "failed")].join("\n");
  expect([...readTests(text)]).toEqual([["testPair", { filter: "ToolrollCompanionUITests/InboxJourney/testPair", passed: false, why: "It gave no reason." }], ["testRow", { filter: "ToolrollCompanionUITests/InboxJourney/testRow", passed: false, why: "gone" }]]);
  // One that hung was stopped by Xcode: it says neither passed nor failed.
  const hung = "Test Case '-[ToolrollCompanionUITests.InboxJourney testStuck]' exceeded execution time allowance of 10 minutes. The test may have hung";
  expect(readTests(hung).get("testStuck")).toEqual({ filter: "ToolrollCompanionUITests/InboxJourney/testStuck", passed: false, why: "It never ended, and was stopped at its time limit." });
  expect(sideOf([SCREEN, "docs/a.md"])).toBe("the app, not the journeys");
  expect(sideOf([JOURNEY, "scripts/companion-e2e-mac.mts"])).toBe("the journeys, not the app");
  expect(sideOf(["src/store.ts", JOURNEY])).toBe("both the app and the journeys");
  expect(sideOf(["docs/a.md"])).toBe("neither the app nor the journeys");
});
