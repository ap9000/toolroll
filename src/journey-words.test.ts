import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { affectedJourneys, chanceSteps, checkJourneyWords, goneLine, journeyMap, wordsOf, JOURNEYS } from "../scripts/journey-words.mjs";

const byName = (a: string, b: string) => a.localeCompare(b);
const REPO = join(import.meta.dirname, "..");
const SUPPORT = `
class JourneyCase: XCTestCase {
    func element(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@ OR value CONTAINS[c] %@", text, text)).firstMatch
    }
    func waitFor(_ text: String, timeout: TimeInterval = 20) { XCTAssertTrue(element(containing: text).waitForExistence(timeout: timeout)) }
    func waitGone(_ text: String) { XCTAssertFalse(element(containing: text).exists) }
}
`;
const APP = `
struct Inbox: View {
    var body: some View { Text("Needs you"); reviewAll }
    // "Only in a comment"
    private var reviewAll: some View { Button("Review all") { open() }.accessibilityIdentifier("work.openDeck") }
    private func row(_ id: String) -> some View { Text(title).accessibilityIdentifier("work.task." + id) }
    private func paired(_ name: String) -> some View { Text("Paired with \\(name) today") }
}
struct Settings: View { var body: some View { Text("Appearance"); Button("Swipe to decide") {} } }
`;
/** A repository with one app file, one test file and what the server says. */
function world(tests: string, app = APP): string {
  const root = mkdtempSync(join(tmpdir(), "journey-words-"));
  const files: Record<string, string> = {
    "ios/ToolrollCompanion/Inbox.swift": app, "ios/ToolrollCompanion/Icons.swift": 'enum Icons { static let tray = "tray.full" }',
    [`${JOURNEYS}/JourneySupport.swift`]: SUPPORT, [`${JOURNEYS}/InboxJourney.swift`]: `final class InboxJourney: JourneyCase {\n${tests}\n}\n`,
    "src/words.ts": 'export const asked = (name: string) => `${name} asks whether to merge`;\n', "scripts/companion-e2e-mac.mts": 'const task = { id: "pick-retry", name: "Studio B" };\n',
  };
  for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); }
  return root;
}
const gone = (tests: string, app?: string) => checkJourneyWords(world(tests, app)).gone.map(one => `${wordsOf(one)} <- ${one.tests.join(" ")}`);

test("this repository's journeys look only for words that exist, and none of their steps rests on chance", () => {
  const { wanted, gone, chance } = checkJourneyWords(REPO);
  expect(gone.map(goneLine)).toEqual([]);
  expect(chance).toEqual([]);
  // A reader that finds nothing would pass too.
  expect(wanted.length).toBeGreaterThan(1_500);
});

test("a word is gone once the app no longer shows it, through every helper that takes it", () => {
  const tests = `
    func open(_ name: String) { app.buttons[name].tap() }
    func test1() { open("Review all"); waitFor("needs YOU") }
    func test2() { open("work.openDeck"); app.staticTexts["Appearance"].tap() }
    func test3() { let row = app.buttons.matching(NSPredicate(format: "identifier == %@", "work.openDeck")).firstMatch; row.tap() }`;
  expect(gone(tests)).toEqual([]);
  expect(gone(tests, APP.replace("work.openDeck", "work.deck").replace("Review all", "Decide").replace('Text("Appearance")', 'Text("Look")')).sort())
    .toEqual(["Appearance <- test2", "Review all <- test1", "work.openDeck <- test2", "work.openDeck <- test3"]);
  expect(gone(`func test1() { waitFor("Only in a comment") }`)).toEqual(["Only in a comment <- test1"]);
});

test("words put together while the app runs count when their parts exist, and what can't be judged is listed", () => {
  const { gone, unsure } = checkJourneyWords(world(`
    func test1() { waitFor("Paired with Studio B today"); app.buttons["work.task.pick-retry"].tap(); waitFor("Studio B asks whether to merge") }
    func test2() { let id = made(); app.buttons[id].tap(); app.buttons["work.task." + id].tap(); app.buttons["work.job." + id].tap() }
    func test3() { waitFor("Paired with Studio Nine today") }`));
  expect(gone.map(wordsOf)).toEqual(["work.job.…"]);
  expect(unsure.map(one => `${wordsOf(one)} (${one.why})`)).toEqual([
    "… (only known while the journey runs)",
    "work.task.… (its fixed part exists, the rest is only known while the journey runs)",
    "Paired with Studio Nine today (the app can make it, but one part of it isn't written anywhere)",
  ]);
});

test("what a journey types itself exists, and the absence of something nothing can show is said apart", () => {
  const { gone, idle } = checkJourneyWords(world(`
    func write(_ words: String) { app.typeText(words) }
    func test1() { write("Sort the packing slips"); waitFor("Sort the packing slips"); waitGone("Streaming run"); XCTAssertFalse(app.buttons["Undo the merge"].exists) }`));
  expect(gone).toEqual([]);
  expect(idle.map(wordsOf).sort(byName)).toEqual(["Streaming run", "Undo the merge"]);
});

const TWO = `
    func testDeck() { app.buttons["work.openDeck"].tap() }
    func testLook() { waitFor("Appearance") }
    func testRow() { app.buttons["work.task.pick-retry"].tap() }`;
const FILE = "ios/ToolrollCompanion/Inbox.swift";
const named = (after: string | null, before: string | null = APP) => { const { journeys, silent } = affectedJourneys(world(TWO, after ?? ""), [{ file: FILE, before, after }]); return { journeys: [...journeys.keys()].sort(byName), silent }; };

test("a change names the journeys whose words are in the code it touched, and says when there are none", () => {
  expect([...journeyMap(world(TWO)).get(FILE)!.keys()].sort(byName)).toEqual(["testDeck", "testLook", "testRow"]);
  expect(named(APP.replace('Text("Appearance");', 'Text("Appearance").bold();'))).toEqual({ journeys: ["testLook"], silent: [] });
  // The button itself didn't change; the screen that showed it did.
  expect(named(APP.replace('Text("Needs you"); reviewAll', 'Text("Needs you"); Menu("More") { }'))).toEqual({ journeys: ["testDeck"], silent: [] });
  expect(named(APP.replace("today", "just now"))).toEqual({ journeys: [], silent: [FILE] });
  // Only a comment and the layout of the code changed.
  expect(named(APP.replace('// "Only in a comment"\n', "\n\n"))).toEqual({ journeys: [], silent: [FILE] });
  const changed = affectedJourneys(world(TWO), [{ file: `${JOURNEYS}/InboxJourney.swift`, before: "class InboxJourney { func testDeck() { } }", after: `class InboxJourney {${TWO}}` }]);
  expect([...changed.journeys.keys()].sort(byName)).toEqual(["testDeck", "testLook", "testRow"]);
});

test.each([
  ["the last tab", 'app.launch()', 'app.launch(on: "For you")'],
  ["the bar's first button", "app.navigationBars.buttons.firstMatch.tap()", 'app.navigationBars.buttons["BackButton"].firstMatch.tap()'],
  ["the bar's button by number", 'app.navigationBars["Notes"].buttons.element(boundBy: 0).tap()', 'app.navigationBars["Notes"].buttons["Done"].tap()'],
  ["whatever isn't on a list", 'app.buttons.matching(NSPredicate(format: "NOT (label IN %@)", known)).firstMatch.tap()', 'app.buttons.matching(NSPredicate(format: "label == %@", known)).firstMatch.tap()'],
  ["a launch option no person has", 'launch(["-approvals.unlockOnOpen.v1", "<false/>", "--screen", "task:receipt-tax"])', 'launch(["--demo", "--screen", "task:receipt-tax"]); launch(["--siri-draft", "Hello"])'],
  ["light and dark before the switch", "XCUIDevice.shared.appearance = .dark", "XCUIDevice.shared.look(.dark); if device.appearance == .dark { }"],
])("a step that rests on chance is refused: %s", (_name, chance, sure) => {
  const steps = (line: string) => chanceSteps([{ file: `${JOURNEYS}/One.swift`, text: `class One: JourneyCase { func test1() { ${line} } }` }]);
  expect(steps(chance)).toHaveLength(1);
  expect(steps(sure)).toEqual([]);
});
