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

test("the reading contract separates same-day versions, joins wraps and keeps hostile markup as text", () => {
  const { versions } = parseChangelog(sample.replaceAll("\n", "\r\n"));
  expect(versions).toEqual([{
    date: "2026-12-11", version: "1.2.3",
    actions: [{ title: null, sentence: ["Restart."] }],
    additions: [
      { title: ["Read code"], sentence: ["Show ", { code: "<img>" }, " and <script> in chat."] },
      { title: null, sentence: ["Open files."] },
    ],
    improvements: [{ title: null, sentence: ["Faster search."] }],
  }, {
    date: "2026-12-11", version: "1.2.2", actions: [], additions: [],
    improvements: [{ title: null, sentence: ["Easier navigation."] }],
  }]);
  const view = whatsNewPage(versions, null, 2027);
  const rendered = drawView({ kind: "whats-new", view }, "", { zone: "UTC", width: 390, locale: "en-US" });
  expect(htmlString(rendered!)).toContain("&lt;img&gt;");
  expect(htmlString(rendered!)).toContain("&lt;script&gt;");
  expect(parseChangelog("## Unreleased\n### New\n- Future\n## 1.2.5 — 2026-02-31\n### New\n- Oops").versions).toEqual([]);
});

test.each(["", " — 2026-10-22 (tagged, not published)", " on npm — 2026-09-30"])(
  "headlines match a whole version even without a standard date (%s)", suffix => {
    const notes = `## 1.2.30\n- Wrong.\n## 1.2.3${suffix}\n- **One change.** Details.\n## 1.2.2\n- Another.`;
    expect(releaseNotes(notes, "1.2.3")).toEqual(["One change"]);
    expect(parseChangelog(notes).versions).toEqual([]);
  },
);

test("only a complete bold lead becomes a title and inline emphasis stays typed", () => {
  const notes = `## 1.2.3 — 2026-12-11
### New
- **Read files**
- **Read files**, including **<script>** and \`code\`.
- **Search** finds **more.**
- **Read files.** Open **\`code\`** first.`;
  const { versions } = parseChangelog(notes);
  expect(versions[0]?.additions).toEqual([
    { title: ["Read files"], sentence: [] },
    { title: null, sentence: [{ strong: ["Read files"] }, ", including ", { strong: ["<script>"] }, " and ", { code: "code" }, "."] },
    { title: null, sentence: [{ strong: ["Search"] }, " finds ", { strong: ["more."] }] },
    { title: ["Read files"], sentence: ["Open ", { strong: [{ code: "code" }] }, " first."] },
  ]);
  expect(releaseNotes(notes, "1.2.3")).toEqual(["Read files", "Read files, including <script> and code.", "Search finds more.", "Read files"]);
  const view = whatsNewPage(versions, null, 2027);
  const rendered = drawView({ kind: "whats-new", view }, "", { zone: "UTC", width: 390, locale: "en-US" });
  expect(htmlString(rendered!)).toContain("&lt;script&gt;");
});

test("only versions with visible items appear in the reader", () => {
  const fixes = (version: string) => `## ${version} — 2026-12-11\n### Fixed\n- Fixed.\n`;
  const { versions } = parseChangelog(fixes("1.2.5") + fixes("1.2.0") + sample);
  expect(versions).toMatchObject([{ version: "1.2.3" }, { version: "1.2.2" }]);
});

test("pages split the same date after ten versions and compare each component numerically", () => {
  const notes = Array.from({ length: 12 }, (_, i) => `## 1.9.${i} — 2026-12-11\n### New\n- Item.\n`);
  const { versions } = parseChangelog(notes.join("") + "## 1.10.0 — 2026-12-11\n### Changed\n- First.");
  const first = whatsNewPage(versions, null, 2026);
  expect(first.versions).toHaveLength(10);
  expect(first.versions.slice(0, 4).map(v => v.version)).toEqual(["1.10.0", "1.9.11", "1.9.10", "1.9.9"]);
  expect(first.earlier).toBe("1.9.3");
  const rest = whatsNewPage(versions, first.earlier, 2026);
  expect(rest.versions.map(v => v.version)).toEqual(["1.9.2", "1.9.1", "1.9.0"]);
  expect(rest.earlier).toBeNull();
  expect(whatsNewPage(versions, "1.9.10", 2026).versions[0]?.version).toBe("1.9.9");
});

test("every packaged page keeps bold markers and split title fragments out of the reading contract", () => {
  const { releases, versions } = parseChangelog(file);
  expect(releases[0]?.version).toBe(PACKAGE_VERSION);
  expect(versions.length).toBeGreaterThan(0);
  let cursor: string | null = null;
  do {
    const page = whatsNewPage(versions, cursor, 2026);
    for (const entry of page.versions) for (const item of [...entry.actions, ...entry.additions, ...entry.improvements]) {
      expect(JSON.stringify(item), entry.version).not.toContain("**");
      if (item.title && typeof item.sentence[0] === "string") expect(item.sentence[0], entry.version).not.toMatch(/^(?:,|[a-z]+\b)/);
    }
    cursor = page.earlier;
  } while (cursor);
});

test("the change log has one section for each version", () => {
  // Two sections with one version, as a merge can leave them, and "You've seen the updates below" has no place to go.
  const all = parseChangelog(file).versions.map(one => one.version);
  expect(all.filter((version, at) => all.indexOf(version) !== at)).toEqual([]);
});
