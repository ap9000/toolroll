/** Reading contract for the web and native clients. No HTML. */
export type NoteText = (string | { code: string } | { strong: NoteText })[];
export type NoteItem = { title: NoteText | null; sentence: NoteText };
type Features = { actions: NoteItem[]; additions: NoteItem[]; improvements: NoteItem[] };
export type UpdateVersion = Features & { version: string; date: string };
export type WhatsNew = { versions: UpdateVersion[]; before: string | null; earlier: string | null; currentYear: number };

export const versionPattern = /^\d+\.\d+\.\d+$/;
export const compareVersions = new Intl.Collator("en", { numeric: true }).compare;

type Release = Features & { version: string; date: string | null; fixes: NoteItem[]; legacy: NoteItem[] };
const sections = new Map<string, keyof Features | "fixes">([
  ["New", "additions"], ["Changed", "improvements"], ["Improved", "improvements"],
  ["Action needed", "actions"], ["Fixed", "fixes"],
]);

function inline(text: string): NoteText {
  return text.split(/(`[^`]+`|\*\*.+?\*\*)/).map((part, i) => {
    if (i % 2 === 0) return part;
    return part.startsWith("`") ? { code: part.slice(1, -1) } : { strong: inline(part.slice(2, -2)) };
  }).filter(Boolean);
}

function plain(text: NoteText): string {
  return text.map(part => typeof part === "string" ? part : "code" in part ? part.code : plain(part.strong)).join("");
}

function item(words: string): NoteItem {
  const title = /^\*\*(.+?)\*\*/.exec(words);
  if (!title || (title[0] !== words && !title[1]!.endsWith("."))) return { title: null, sentence: inline(words) };
  return { title: inline(title[1]!.replace(/\.$/, "")), sentence: inline(words.slice(title[0].length).trim()) };
}

function validDay(date: string): boolean {
  if (!/^\d{4}-\d\d-\d\d$/.test(date)) return false;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

/** Keep per-version details for update headlines. Only dated, sectioned notes belong in the reader. */
export function parseChangelog(text: string): { releases: Release[]; versions: UpdateVersion[] } {
  const releases: Release[] = [];
  let release: Release | undefined;
  let list: NoteItem[] | undefined;
  let words = "";
  let intro = "";
  function finishRelease() {
    // Some republished versions consist solely of a line pointing to the original release.
    if (release && intro) release.legacy.push(item(intro));
    intro = "";
  }
  function flush() {
    if (list && words) list.push(item(words));
    words = "";
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (words && /^\s/.test(line)) {
      words += " " + line.trim();
      continue;
    }
    flush();
    if (line.startsWith("## ")) {
      finishRelease();
      const version = /^## (\S+)(?: |$)/.exec(line)?.[1];
      const date = /^## \d+\.\d+\.\d+ — (\S+)$/.exec(line)?.[1];
      release = undefined;
      if (version && version !== "Unreleased") {
        release = { version, date: date && validDay(date) ? date : null, actions: [], additions: [], improvements: [], fixes: [], legacy: [] };
        releases.push(release);
      }
      list = release?.legacy;
    } else if (release && line) {
      const heading = /^(?:### (.+)|\*\*(.+)\*\*)$/.exec(line);
      if (heading || line.startsWith("- ")) intro = "";
      if (heading) {
        const section = sections.get(heading[1] ?? heading[2]!);
        list = section && release[section];
      } else if (line.startsWith("- ")) {
        words = line.slice(2).trim();
      } else if (list === release.legacy && !list.length && !intro) {
        intro = line;
      }
    }
  }
  flush();
  finishRelease();

  const versions: UpdateVersion[] = [];
  for (const { version, date, actions, additions, improvements } of releases) {
    if (date && (actions.length || additions.length || improvements.length)) {
      versions.push({ version, date, actions, additions, improvements });
    }
  }
  versions.sort((a, b) => compareVersions(b.version, a.version));
  return { releases, versions };
}

/** An update may be all fixes. Older packages have bullets without section headings. */
export function headlines(releases: Release[], version: string): string[] {
  const r = releases.find(one => one.version === version);
  if (!r) return [];
  const rest = r.additions.length ? r.additions : [...r.improvements, ...r.fixes, ...r.legacy];
  return [...r.actions, ...rest].map(({ title, sentence }) => plain(title ?? sentence)).filter(Boolean).slice(0, 6);
}

export function whatsNewPage(all: UpdateVersion[], cursor: string | null, currentYear: number): WhatsNew {
  const before = cursor && versionPattern.test(cursor) ? cursor : null;
  const remaining = before ? all.filter(entry => compareVersions(entry.version, before) < 0) : all;
  const versions = remaining.slice(0, 10);
  return { versions, before, currentYear, earlier: remaining.length > versions.length ? versions.at(-1)!.version : null };
}
