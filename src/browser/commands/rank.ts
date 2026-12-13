export type Recent = { id: string; count: number; lastAt: number };
export type Match = { key: string; title: string; sub: string; aliases?: string; weight?: number };

const fold = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/** Whole names and aliases, then word starts, then substrings. Stable ties keep the owner's order. */
export function rank<T extends Match>(entries: readonly T[], raw: string, limit = 24): T[] {
  const query = fold(raw.trim());
  const words = query.split(/\s+/);
  const hits: { item: T; score: number }[] = [];
  for (const item of entries) {
    let score = item.weight ?? 0;
    if (query) {
      const title = fold(item.title);
      const aliases = fold(item.aliases ?? "");
      const text = `${title} ${aliases} ${fold(item.sub)}`;
      if (!words.every(word => text.includes(word))) continue;
      score = Math.min(score, 9) + (title === query || aliases.split("|").includes(query) ? 60 :
        title.startsWith(query) ? 50 : title.includes(" " + query) ? 40 : title.includes(query) ? 30 :
          words.every(word => (" " + text).includes(" " + word)) ? 20 : 10);
    }
    hits.push({ item, score });
  }
  const seen = new Set<string>();
  const results: T[] = [];
  for (const { item } of hits.sort((a, b) => b.score - a.score)) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    results.push(item);
    if (results.length === limit) break;
  }
  return results;
}

export function recentCommands(key: string): Recent[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(parsed)) return parsed.flatMap((row): Recent[] =>
      row && typeof row.id === "string" && /^[a-z]+\.[a-z-]+$/.test(row.id) && Number.isSafeInteger(row.count) && Number.isSafeInteger(row.lastAt)
        ? [{ id: row.id, count: row.count, lastAt: row.lastAt }] : []).slice(0, 12);
  } catch { /* Storage is optional. */ }
  return [];
}

export function remember(key: string, id: string) {
  if (!/^[a-z]+\.[a-z-]+$/.test(id)) return;
  const history = recentCommands(key);
  const count = (history.find(one => one.id === id)?.count ?? 0) + 1;
  const updated = [{ id, count, lastAt: Date.now() }, ...history.filter(one => one.id !== id)];
  try { localStorage.setItem(key, JSON.stringify(updated.slice(0, 12))); } catch { /* Private browsing. */ }
}
