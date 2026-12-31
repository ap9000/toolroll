import { sharedWith } from "./crew/everyone.js";
import { scanForSecrets } from "./evidence.js";
import { intent, journal, restore, revision } from "./page-journal.js";
import { pageSections } from "./page-sections.js";
import { replaceLockedPage, withPageLock, pageSource, pageOptions, pageProjectId, readPage, type PageRecord } from "./pages.js";
import { pageParts, plainPreview } from "./contracts/canvas-page.js";
import { historyIncludesProject } from "./principal.js";
import type { LeadPageRef } from "./contracts/engine-api.js";
import type { LeadMessage, Store } from "./store.js";

function clean(text: string, limit: number) {
  if (scanForSecrets(text).length || /\bgh[opusr]_[A-Za-z0-9]{36}/.test(text)) return "";
  return Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim()).slice(0, limit).join("");
}

function sections(body: string) {
  const parts = new Map<string, string>();
  for (const section of pageSections(body)) {
    const title = section.path.at(-1)!;
    parts.set(title, (parts.get(title) ?? "") + section.sectionDigest);
  }
  return parts;
}

function changes(before: PageRecord | null, after: PageRecord) {
  if (!before) return "Created";
  const old = sections(before.body), next = sections(after.body);
  const names = [...new Set([...next.keys(), ...old.keys()])].filter(key => next.get(key) !== old.get(key))
    .slice(0, 3).map(key => clean(key, 36)).filter(Boolean);
  return names.length && names.length <= 2 ? "Updated " + names.join(" and ") : "Updated";
}

/** Only the file writer has both the checked preimage and the actual bytes it published. */
export function recordReplyPage(store: Store, turn: number, repo: string, project: string, before: PageRecord | null, page: PageRecord, attach: boolean, at = page.frontmatter.updated_at, pending = false) {
  const content = (record: PageRecord) => {
    const { title, genre, status, links, thread_ids, task_ids, chosen_option } = record.frontmatter;
    return JSON.stringify([pageSource(record), title, genre, status, links, thread_ids, task_ids, chosen_option]);
  };
  if (before && content(before) === content(page)) return;
  const action = attach ? "Attached" : changes(before, page);
  const row = store.handle.prepare(`INSERT INTO lead_turn_page_ref(turn, thread, repo, project, slug, action, actor, at, digest, options)
    SELECT id, thread, ?, ?, ?, ?, ?, ?, ?, ? FROM mate_turn WHERE id=?
    ON CONFLICT(turn, project, slug) DO UPDATE SET
      action=CASE WHEN action='Created' OR (excluded.action='Attached' AND action LIKE 'Updated%') THEN action ELSE excluded.action END,
      at=excluded.at, digest=excluded.digest, options=excluded.options, revision=revision+1 RETURNING id`)
    .get(repo, project, page.slug, action, "Lead", at, pending ? "pending:" + page.digest : page.digest, Number(pageOptions(page.body, page.frontmatter.genre).length > 0), turn);
  return row && Number(row["id"]);
}

export function prepareReplyPage(store: Store, turn: number, repo: string, project: string, before: PageRecord,
  page: PageRecord, attach: boolean, actor: string, reason: string, now: Date, sectionId?: string) {
  const change = revision(actor, reason, now, before, page, sectionId);
  return store.transact(() => {
    // Preserve an earlier card if this is another edit in the same reply and the writer dies.
    const existing = store.handle.prepare("SELECT id FROM lead_turn_page_ref WHERE turn=? AND project=? AND slug=?")
      .get(turn, project, page.slug);
    const id = existing ? Number(existing["id"]) : recordReplyPage(store, turn, repo, project, before, page, attach, change.at, true);
    if (!id) throw Error("This reply is no longer available.");
    const commit = intent(store, id, now, change);
    if (!existing) return commit;
    return () => store.transact(() => {
      if (!store.handle.prepare("SELECT 1 FROM lead_turn_page_ref WHERE id=?").get(id)) return;
      recordReplyPage(store, turn, repo, project, before, page, attach, change.at);
      commit();
    });
  });
}

type Row = { digest: string; id: number; turn: number; project: string; repo: string; slug: string; action: string; actor: string; at: string;
  latest: number; options: number; revision: number; ceiling_digest: string };

/** Both paths begin with the authenticated caller's current ceiling. No paths or Page text in the chat envelope. */
function admitted(store: Store, person: string, repos: readonly string[], field: "id" | "turn", keys: number[]) {
  if (!keys.length || !repos.length) return [];
  const rows = store.handle.prepare(`SELECT r.*, h.ceiling_digest, NOT EXISTS (
    SELECT 1 FROM lead_turn_page_ref n JOIN mate_turn newer ON newer.id=n.turn AND newer.thread=n.thread
    WHERE n.thread=r.thread AND n.project=r.project AND n.slug=r.slug AND n.turn>r.turn
      AND (newer.state='running' OR EXISTS (
        SELECT 1 FROM lead_message m WHERE m.thread=n.thread AND m.turn=n.turn AND m.role='assistant'
      ))
  ) AS latest FROM lead_turn_page_ref r JOIN lead_thread h ON h.id=r.thread
    JOIN mate_turn t ON t.id=r.turn AND t.thread=h.id JOIN project p ON p.path=r.repo
    WHERE r.${field} IN (${keys.map(() => "?").join(",")}) AND h.approver=? AND t.approver=? ORDER BY r.id`)
    .all(...keys, person, person) as Row[];
  if (!rows.length) return [];
  const account = store.accountOf(person);
  if (!account || account.revokedAt || account.role !== "approver") return [];
  const identities = new Map<string, string | null>();
  return rows.filter(row => {
    if (!repos.includes(row.repo) || !historyIncludesProject(row.ceiling_digest, account, row.repo) || !store.accountCanAccess(person, row.repo)) return false;
    if (!identities.has(row.repo)) identities.set(row.repo, pageProjectId(row.repo));
    if (identities.get(row.repo) !== row.project) return false;
    if (!row.digest.startsWith("pending:")) return true;
    const current = readPage(row.repo, row.slug);
    return current.ok && row.digest === "pending:" + current.page.digest;
  });
}

export function pageRefsFor(store: Store, person: string, repos: readonly string[], turns: number[]) {
  const out = new Map<number, LeadPageRef[]>();
  for (const { id, turn, latest, options, revision } of admitted(store, person, repos, "turn", turns)) {
    const refs = out.get(turn) ?? [];
    refs.push({ id, latest: !!latest, options: !!options, revision });
    out.set(turn, refs);
  }
  return out;
}

/** What each message shows beside its words: a reply's pages, and the crew a message also went to. */
export function projectReplyPages(store: Store, person: string, repos: readonly string[], messages: LeadMessage[], running?: number) {
  const mine = messages.filter(m => m.role === "operator"), shared = mine[0] ? sharedWith(store, person, repos, mine[0].thread, mine.map(m => m.id)) : null;
  for (const m of shared?.size ? mine : []) { const crew = shared!.get(m.id); if (crew) m.crew = crew; }
  const targets = new Map<number, LeadMessage>();
  for (const m of messages) {
    if (m.turn !== null && (m.role === "assistant" || (m.turn === running && !targets.has(m.turn)))) targets.set(m.turn, m);
  }
  for (const [turn, refs] of pageRefsFor(store, person, repos, [...targets.keys()])) targets.get(turn)!.pageRefs = refs;
}

export function replyPageIds(input: unknown): number[] | null {
  if (typeof input !== "string" || !/^[1-9]\d{0,15}(,[1-9]\d{0,15}){0,47}$/.test(input)) return null;
  const ids = input.split(",").map(Number);
  return ids.every(Number.isSafeInteger) ? ids : null;
}

export function replyPages(store: Store, person: string, repos: readonly string[], ids: number[], now?: Date) {
  const seen = new Map<string, ReturnType<typeof readPage>>();
  return admitted(store, person, repos, "id", ids.slice(0, 48)).map(row => {
    const { id, project, slug, actor, at } = row;
    const key = project + slug;
    const read = seen.get(key) ?? readPage(row.repo, slug);
    seen.set(key, read);
    if (!read.ok) return { id, deleted: read.status === 404 };
    const { frontmatter: meta, body, digest } = read.page;
    const options = meta.genre === "deck" || meta.genre === "app"
      ? []
      : pageParts(body).options.map(o => {
        const preview = clean(plainPreview(o.body, 110), 110);
        return {
          key: o.key,
          title: clean(o.title, 48),
          ...(preview ? { preview } : {}),
          ...(o.recommended ? { recommended: true } : {}),
        };
      });
    const entry = now && journal(store, id, now, digest);
    return { id, project, slug, actor, at, undo: entry?.undo ? undefined : entry?.token,
      undone: entry?.undo ? true : undefined, latest: !!row.latest, digest, genre: meta.genre, status: meta.status,
      action: clean(row.action, 90) || "Updated", title: clean(meta.title, 160) || "Page", chosenOption: meta.chosen_option, options };
  });
}

const missing = () => ({ ok: false as const, status: 404, error: "unavailable", message: "This edit is no longer available." });
const changed = () => ({ ok: false as const, status: 409, error: "stale", message: "This part of the page has changed since the Lead edited it." });

export function undoReplyPage(store: Store, person: string, projects: () => readonly string[], project: string, slug: string,
  ref: unknown, token: unknown, now: Date) {
  if (typeof ref !== "string" || !/^[1-9]\d{0,15}$/.test(ref) || !Number.isSafeInteger(Number(ref)) ||
      typeof token !== "string" || token.length !== 36) return missing();
  const id = Number(ref);
  const lookup = () => {
    const row = admitted(store, person, projects(), "id", [id])[0];
    return row && row.project === project && row.slug === slug && !store.isDemo() ? row : null;
  };
  const row = lookup();
  if (!row) return missing();
  return withPageLock(row.repo, slug, () => {
    const allowed = () => lookup()?.repo === row.repo;
    if (!allowed()) return missing();
    const current = readPage(row.repo, slug);
    if (!current.ok) return missing();
    const entry = journal(store, id, now, current.page.digest);
    if (!entry || entry.token !== token) return missing();
    const done = { ok: true as const, undone: true };
    if (entry.undo) return done;
    const restored = restore(current.page, entry);
    if (restored === null) return changed();
    const rationale = "Undid the Lead’s edit.";
    const saved = replaceLockedPage(row.repo, current.page, restored, { actor: person, rationale, now, allowed,
      prepare(before, after) {
        const edit = revision(person, rationale, now, before, after);
        return store.transact(() => intent(store, id, now, edit, token));
      } });
    return saved.ok ? done : saved.error === "stale" ? changed() : saved;
  });
}
