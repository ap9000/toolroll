import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { htmlString } from "./html.js";
import { drawView } from "./workspace-ssr.js";
import { parseChangelog, whatsNewPage } from "./whats-new.js";
import { releaseNotes } from "./toolroll-update.js";
import { PACKAGE_VERSION } from "./version.js";

const file = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
const sample = `## 1.2.4 — 2026-12-12
Faster startup.
### Fixed
- Chat opens
  more quickly.

## 1.2.2 — 2026-12-11
Small changes.
### Improved
- Easier navigation.
## 1.2.3 — 2026-12-11
Read code.
### New
- **Read code.** Show \`<img>\` and
  <script> in chat.
- Open files.
### Changed
- Faster search.
### Action needed
- Restart.
## 1.2.1 — 2026-12-10
- **Legacy entry.** Skip this.`;

test("update headlines put required actions before new titles and fall back to other items", () => {
  expect(releaseNotes(sample, "1.2.4")).toEqual(["Chat opens more quickly."]);
  expect(releaseNotes(sample, "1.2.3")).toEqual(["Restart.", "Read code", "Open files."]);
  expect(releaseNotes(sample, "1.2.2")).toEqual(["Easier navigation."]);
  expect(releaseNotes(sample, "1.2.1")).toEqual(["Legacy entry"]);
  expect(releaseNotes(sample, "1.2.0")).toEqual([]);
});

test("the reading contract groups versions by day, joins wraps and keeps hostile markup as text", () => {
  const { days } = parseChangelog(sample.replaceAll("\n", "\r\n"));
  expect(days).toEqual([{
    date: "2026-12-11", firstVersion: "1.2.2", lastVersion: "1.2.3",
    actions: [{ title: null, sentence: ["Restart."] }],
    additions: [
      { title: ["Read code"], sentence: ["Show ", { code: "<img>" }, " and <script> in chat."] },
      { title: null, sentence: ["Open files."] },
    ],
    improvements: [{ title: null, sentence: ["Easier navigation."] }, { title: null, sentence: ["Faster search."] }],
  }]);
  const view = whatsNewPage(days, null, 2027);
  const rendered = drawView({ kind: "whats-new", view }, "", { zone: "UTC", width: 390, locale: "en-US" });
  expect(htmlString(rendered!)).toContain("&lt;img&gt;");
  expect(htmlString(rendered!)).toContain("&lt;script&gt;");
  expect(parseChangelog("## Unreleased\n### New\n- Future\n## 1.2.5 — 2026-02-31\n### New\n- Oops").days).toEqual([]);
});

test.each(["", " — 2026-10-22 (tagged, not published)", " on npm — 2026-09-30"])(
  "headlines match a whole version even without a standard date (%s)", suffix => {
    const notes = `## 1.2.30\n- Wrong.\n## 1.2.3${suffix}\n- **One change.** Details.\n## 1.2.2\n- Another.`;
    expect(releaseNotes(notes, "1.2.3")).toEqual(["One change"]);
    expect(parseChangelog(notes).days).toEqual([]);
  },
);

test("only a complete bold lead becomes a title and inline emphasis stays typed", () => {
  const notes = `## 1.2.3 — 2026-12-11
### New
- **Read files**
- **Read files**, including **<script>** and \`code\`.
- **Search** finds **more.**
- **Read files.** Open **\`code\`** first.`;
  const { days } = parseChangelog(notes);
  expect(days[0]?.additions).toEqual([
    { title: ["Read files"], sentence: [] },
    { title: null, sentence: [{ strong: ["Read files"] }, ", including ", { strong: ["<script>"] }, " and ", { code: "code" }, "."] },
    { title: null, sentence: [{ strong: ["Search"] }, " finds ", { strong: ["more."] }] },
    { title: ["Read files"], sentence: ["Open ", { strong: [{ code: "code" }] }, " first."] },
  ]);
  expect(releaseNotes(notes, "1.2.3")).toEqual(["Read files", "Read files, including <script> and code.", "Search finds more.", "Read files"]);
  const view = whatsNewPage(days, null, 2027);
  const rendered = drawView({ kind: "whats-new", view }, "", { zone: "UTC", width: 390, locale: "en-US" });
  expect(htmlString(rendered!)).toContain("&lt;script&gt;");
});

test("only versions with visible items contribute to either end of the day’s range", () => {
  const fixes = (version: string) => `## ${version} — 2026-12-11\n### Fixed\n- Fixed.\n`;
  const { days } = parseChangelog(fixes("1.2.5") + fixes("1.2.0") + sample);
  expect(days).toMatchObject([{ firstVersion: "1.2.2", lastVersion: "1.2.3" }]);
});

test("every packaged page keeps bold markers and split title fragments out of the reading contract", () => {
  const { releases, days } = parseChangelog(file);
  expect(releases[0]?.version).toBe(PACKAGE_VERSION);
  expect(days.length).toBeGreaterThan(0);
  let cursor: string | null = null;
  do {
    const page = whatsNewPage(days, cursor, 2026);
    for (const day of page.days) for (const item of [...day.actions, ...day.additions, ...day.improvements]) {
      expect(JSON.stringify(item), day.date).not.toContain("**");
      if (item.title && typeof item.sentence[0] === "string") expect(item.sentence[0], day.date).not.toMatch(/^(?:,|[a-z]+\b)/);
    }
    cursor = page.earlier;
  } while (cursor);
});
