import { randomUUID } from "node:crypto";
import { pageContentDigest, pageSource, stableHeader, pageHeader, parsePage, type PageRecord } from "./pages.js";
import { uniqueSection } from "./page-sections.js";
import type { Store } from "./store.js";

// The existing private SQLite key/value store also holds project Lead settings.
// One bounded value per immutable card id. Never put file bytes in a reply or a replay receipt.
const key = (id: number) => "page-revision:" + id;
const cutoff = (now: Date) => new Date(now.getTime() - 30 * 86_400_000).toISOString();
type Change = {
  actor: string; reason: string; at: string; expected: string; before: string; next: string; content?: string;
  section?: { id: string; after: string };
};
type Journal = { token: string; edits: Change[]; undo?: Change; pending?: boolean; previousToken?: string };

export function revision(actor: string, reason: string, now: Date, before: PageRecord, after: PageRecord, sectionId?: string): Change {
  const section = sectionId && uniqueSection(after.body, sectionId);
  return { actor, reason, at: now.toISOString(), expected: before.digest, before: pageHeader(before) + pageSource(before), next: after.digest,
    ...(section ? { section: { id: section.sectionId, after: section.sectionDigest } } : { content: pageContentDigest(after) }) };
}

export function journal(store: Store, id: number, now: Date, digest: string): Journal | undefined {
  const row = store.handle.prepare("SELECT value FROM installation_fact WHERE key=? AND created_at>=?").get(key(id), cutoff(now));
  if (!row) return;
  const entry = JSON.parse(String(row["value"])) as Journal;
  if (entry.pending) {
    // A killed writer cannot report success. Only the exact postimage proves it published.
    const intent = entry.undo ?? entry.edits.at(-1)!;
    if (intent.next !== digest) {
      if (entry.undo) {
        if (intent.expected !== digest) return;
        delete entry.undo;
      } else {
        if (!entry.previousToken || entry.edits.length < 2) return;
        entry.edits.pop();
        entry.token = entry.previousToken;
      }
    }
    delete entry.pending;
    delete entry.previousToken;
  }
  return entry;
}

function save(store: Store, id: number, entry: Journal, now: Date) {
  const value = JSON.stringify(entry);
  // Reserve a full, JSON-escaped preimage for Undo even on a full reply.
  if (Buffer.byteLength(value) > (entry.undo ? 4 : 2) * 1024 * 1024) throw Error("Too many edits in one reply.");
  store.handle.prepare("INSERT OR REPLACE INTO installation_fact(key,value,created_at) VALUES(?,?,?)")
    .run(key(id), value, now.toISOString());
}

/** Short transactions bookend the rename. No store transaction spans a filesystem call. */
export function intent(store: Store, id: number, now: Date, change: Change, undo?: string) {
  const prior = journal(store, id, now, change.expected);
  if (undo && (!prior || prior.token !== undo || prior.undo)) throw Error("This edit is unavailable.");
  const entry: Journal = undo && prior ? { ...prior, undo: change, pending: true } :
    { token: randomUUID(), edits: [...(prior && !prior.undo ? prior.edits : []), change], pending: true,
      ...(prior && !prior.undo ? { previousToken: prior.token } : {}) };
  save(store, id, entry, now);
  store.handle.prepare(`DELETE FROM installation_fact WHERE key GLOB 'page-revision:*' AND
    (created_at < ? OR key IN (SELECT key FROM installation_fact WHERE key GLOB 'page-revision:*'
      AND key <> ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 127))`).run(cutoff(now), key(id));
  return () => store.transact(() => {
    delete entry.pending;
    delete entry.previousToken;
    // Project deletion or taking back a message must not bring an orphaned preimage back.
    if (!store.handle.prepare("SELECT 1 FROM lead_turn_page_ref WHERE id=?").get(id)) return;
    save(store, id, entry, now);
    store.handle.prepare("UPDATE lead_turn_page_ref SET revision=revision+1, digest=? WHERE id=?").run(change.next, id);
  });
}

/** Reverse the whole reply in memory before making a single replacement. */
export function restore(page: PageRecord, entry: Journal) {
  let current = page;
  for (const edit of [...entry.edits].reverse()) {
    const old = parsePage(page.slug, edit.before);
    if (!old.ok || old.page.digest !== edit.expected) return null;
    if (current.digest === edit.next || (edit.content && pageContentDigest(current) === edit.content)) { current = old.page; continue; }
    if (!edit.section || stableHeader(current) !== stableHeader(old.page)) return null;
    const target = uniqueSection(current.body, edit.section.id), before = uniqueSection(old.page.body, edit.section.id);
    if (!target || !before || target.sectionDigest !== edit.section.after) return null;
    const body = current.body.slice(0, target.start) + old.page.body.slice(before.start, before.end) + current.body.slice(target.end);
    const restored = parsePage(page.slug, pageHeader(current) + body);
    if (!restored.ok || uniqueSection(body, edit.section.id)?.sectionDigest !== before.sectionDigest) return null;
    current = restored.page;
  }
  return { header: pageHeader(current), body: pageSource(current) };
}
