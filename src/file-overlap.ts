/** Advisory only. Builders share bounded observations through the existing derived-data store.
 * Only the builder compares files. Readers check both attempts still belong to the same project. */
import { safeProgress } from "./live-records.js";
import { looksLikeProtocolFile } from "./evidence.js";
import type { Store } from "./store.js";

const MAX_BRANCHES = 32;
const MAX_FILES = 128;

function paths(value: unknown, planned: boolean): string[] {
  if (typeof value === "string" && value.length <= 32_768) {
    try { value = JSON.parse(value); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  const result = new Set<string>();
  for (const raw of value.slice(0, 400)) {
    if (typeof raw !== "string" || raw.length > 200) continue;
    const path = planned ? raw.trim().replace(/^(?:\.\/)+/, "") : raw;
    if (!path || path.includes("\uFFFD") || /[\x00-\x1f\x7f\\]/.test(path) || (planned && /[*?{}[\]]/.test(path))) continue;
    const parts = path.split("/");
    if (parts.some(p => !p || p === "." || p === ".." || p === ".git" || p === "node_modules")
      || looksLikeProtocolFile(parts[0]!) || safeProgress(path, false, 200) !== path) continue;
    result.add(path);
    if (result.size === MAX_FILES) break;
  }
  return [...result].sort();
}

type Lane = { run: number; ref: number; branch: string; actual: Set<string>; files: Set<string> };
function shared(a: Lane, b: Lane) {
  if (a.ref === b.ref || a.branch === b.branch) return [];
  const both: string[] = [], possible: string[] = [];
  for (const path of a.files) if (b.files.has(path)) {
    (a.actual.has(path) && b.actual.has(path) ? both : possible).push(path);
  }
  // Don't imply a planned edit has already happened.
  const files = [...both.sort(), ...possible.sort()];
  if (!files.length) return [];
  const names = files.slice(0, 2).map((name, i) => both.length && i >= both.length ? `${name} (planned)` : name)
    .join(", ") + (files.length > 2 ? ` and ${files.length - 2} more` : "");
  return [{ peer: b.run, changed: both.length > 0, names }];
}

export function noteBranchFiles(store: Store, run: number, key: string, changed: string[], now: Date): void {
  const actual = paths(changed, false);
  const db = store.handle;
  const project = db.prepare(`SELECT t.repo FROM run r JOIN task_ref t ON t.id=r.task_ref
    WHERE r.id=? AND r.attempt_key=? AND r.role='builder' AND r.outcome IS NULL AND r.branch IS NOT NULL
    AND t.backend='built-in' AND t.repo IS NOT NULL`);
  const repo = project.get(run, key)?.["repo"];
  if (typeof repo !== "string" || !repo) return;
  const open = db.prepare(`SELECT r.id, r.task_ref, r.branch,
      CASE WHEN length(s.touches)<=32768 THEN s.touches END AS touches,
      CASE WHEN json_valid(f.value) THEN CASE WHEN json_extract(f.value,'$.repo')=t.repo
        THEN json_extract(f.value,'$.files') END END AS observed
    FROM run r INDEXED BY agent_board_open JOIN task_ref t ON t.id=r.task_ref
    LEFT JOIN task_scope s ON s.task_id=t.external_id
    LEFT JOIN housekeeping_cursor f ON f.key='lane-files:'||r.id
    WHERE r.role='builder' AND r.outcome IS NULL AND r.branch IS NOT NULL AND t.backend='built-in' AND t.repo=?
      AND NOT EXISTS (SELECT 1 FROM run x WHERE x.task_ref=r.task_ref AND x.role='builder' AND x.id>r.id)
    ORDER BY r.id DESC LIMIT ?`);
  const rows = open.all(repo, MAX_BRANCHES);
  if (!rows.some(row => row["id"] === run)) return;
  const lanes = rows.map(row => {
    const id = Number(row["id"]);
    const files = id === run ? actual : paths(row["observed"], false);
    return { run: id, ref: Number(row["task_ref"]), branch: String(row["branch"]),
      actual: new Set(files), files: new Set([...files, ...paths(row["touches"], true)]) };
  });
  const updates = lanes.map(lane => {
    const matches = lanes.flatMap(peer => shared(lane, peer)).sort((a, b) => Number(b.changed) - Number(a.changed));
    return { name: `lane-overlap:${lane.run}`, value: matches.length ? JSON.stringify({ repo, matches: matches.slice(0, 3) }) : null };
  });

  // Compare outside the write lock. If a peer beat us to publication, leave its newer results alone.
  store.transact(() => {
    if (project.get(run, key)?.["repo"] !== repo) return;
    const current = open.all(repo, MAX_BRANCHES);
    if (current.length !== rows.length || rows.some((row, i) => Object.keys(row).some(k => current[i]![k] !== row[k]))) return;
    const save = db.prepare(`INSERT INTO housekeeping_cursor(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE value<>excluded.value`);
    const clear = db.prepare("DELETE FROM housekeeping_cursor WHERE key=?");
    const at = now.toISOString();
    save.run(`lane-files:${run}`, JSON.stringify({ repo, files: actual }), at);
    for (const { name, value } of updates) {
      if (value === null) clear.run(name);
      else save.run(name, value, at);
    }
  });
}

/** Include only open peers in the live fingerprint so finishing clears both lines immediately. */
export const overlapStamp = (id: "n.run" | "r.id") => `(SELECT group_concat(j.value)
  FROM housekeeping_cursor h CROSS JOIN json_each(CASE WHEN json_valid(h.value) THEN h.value END,'$.matches') j
  CROSS JOIN run b ON b.id=json_extract(j.value,'$.peer') AND b.outcome IS NULL WHERE h.key='lane-overlap:'||${id})`;

/** Keep a peer's name out of a moved task and drop the line as soon as either attempt ends. */
export function fileOverlapOf(store: Store, run: number | string): { fileOverlap?: string } {
  try {
    const rows = store.handle.prepare(`SELECT t.title, p.external_id, j.value FROM task_ref a
      JOIN run r ON r.task_ref=a.id AND r.outcome IS NULL AND r.role='builder'
      JOIN housekeeping_cursor h ON h.key='lane-overlap:'||r.id AND json_extract(h.value,'$.repo')=a.repo
      JOIN json_each(h.value,'$.matches') j
      CROSS JOIN run b ON b.id=json_extract(j.value,'$.peer') AND b.outcome IS NULL AND b.role='builder' AND b.branch<>r.branch
      JOIN task_ref p ON p.id=b.task_ref AND p.id<>a.id AND p.repo=a.repo AND p.backend='built-in'
      JOIN task t ON t.id=p.external_id
      WHERE a.backend='built-in'
        AND NOT EXISTS (SELECT 1 FROM run x WHERE x.task_ref=r.task_ref AND x.role='builder' AND x.id>r.id)
        AND NOT EXISTS (SELECT 1 FROM run x WHERE x.task_ref=b.task_ref AND x.role='builder' AND x.id>b.id)
        AND ${typeof run === "number" ? "r.id=?" : "a.external_id=?"} LIMIT 3`).all(run);
    if (!rows.length) return {};
    const lines = rows.slice(0, 2).map(row => {
      const match = JSON.parse(String(row["value"]));
      const title = safeProgress(row["title"], false, 48) || safeProgress(row["external_id"]);
      if (!title || typeof match.names !== "string") return "";
      return `${match.changed ? "Also changed by" : "May overlap with"} “${title}” · ${match.names}`;
    }).filter(Boolean);
    return lines.length ? { fileOverlap: lines.join(" · ") + (rows.length > 2 ? " · …" : "") } : {};
  } catch { return {}; }
}
