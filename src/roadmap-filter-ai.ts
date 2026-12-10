/**
 * Read-only Lead "describe what you want" natural-language Roadmap filter preview (plan §§4–5, Slice 1B).
 *
 * Security & operational invariants:
 * - Strictly read-only (zero DB writes, zero mutation authority).
 * - Evaluates candidate filters against the board's real columns, schemas, and visible projects
 *   under the viewer's exact `RoadmapViewerAccess` so `matchCount` never leaks hidden repos.
 * - Deterministic & offline-capable: translates plain English into a strictly typed `RoadmapFilterSpec`
 *   with a clear human explanation and unrecognized terms so the user can review before applying.
 */
import { parseRoadmapLabel } from "./contracts/roadmap.js";
import { readRoadmapBoard, readRoadmapSchema, type RoadmapViewerAccess } from "./roadmap-reads.js";
import {
  ROADMAP_GLOBAL_BOARD_ID,
  type RoadmapCreatedVia,
  type RoadmapFilterPreviewRead,
  type RoadmapFilterSpec,
  type RoadmapPriority,
  type RoadmapProvenance,
} from "./roadmap-types.js";
import type { Store } from "./store.js";

const STOP_WORDS = new Set([
  "a", "an", "all", "and", "any", "are", "as", "at", "be", "by", "cards", "everything", "filter",
  "find", "for", "from", "get", "has", "have", "in", "is", "item", "items", "labeled", "labelled",
  "labels", "list", "me", "my", "of", "on", "only", "or", "priority", "roadmap", "show", "stuff",
  "tagged", "tasks", "that", "the", "this", "things", "to", "type", "where", "which", "with", "work",
]);

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Translate a natural-language filter description into a read-only typed `RoadmapFilterSpec` preview
 * with an explanation and exact viewer-scoped `matchCount`.
 */
export function previewRoadmapAiFilter(
  store: Store,
  access: RoadmapViewerAccess,
  now: Date,
  input: { prompt: string; boardId?: string },
): RoadmapFilterPreviewRead | null {
  const boardId = input.boardId?.trim() || ROADMAP_GLOBAL_BOARD_ID;
  const schemaRead = readRoadmapSchema(store, access, { boardId });
  if (schemaRead === null) return null;

  const prompt = input.prompt.trim().slice(0, 500);
  let remaining = ` ${prompt} `;

  const filter: RoadmapFilterSpec = {};
  const explain: string[] = [];

  const consume = (re: RegExp): boolean => {
    if (!re.test(remaining)) return false;
    remaining = remaining.replace(re, " ");
    return true;
  };

  // 1. Explicit key=value or #tag labels
  const labels: string[] = [];
  const labelPairs: { k: string; v: string }[] = [];
  remaining = remaining.replace(/(?:^|\s)(?:#([a-z0-9][a-z0-9._-]{0,31}(?:=[a-z0-9][a-z0-9._-]{0,31})?)|([a-z0-9][a-z0-9._-]{0,31}=[a-z0-9][a-z0-9._-]{0,31}))(?=\s|$)/gi, (full, hashVal, kvVal) => {
    const raw = String(hashVal ?? kvVal ?? "");
    const parsed = parseRoadmapLabel(raw);
    if (!parsed.ok) return full;
    const token = `${parsed.label.k}=${parsed.label.v}`;
    if (!labels.includes(token)) {
      labels.push(token);
      labelPairs.push(parsed.label);
    }
    return " ";
  });
  if (labels.length > 0) {
    filter.labels = labels;
    explain.push(`labels ${labels.join(", ")}`);
  }

  // 2. Priority keywords
  const priorities: RoadmapPriority[] = [];
  const addPrio = (p: RoadmapPriority) => { if (!priorities.includes(p)) priorities.push(p); };
  if (consume(/\b(?:high(?:\s+priority)?|urgent|p3|critical)\b/gi)) addPrio(3);
  if (consume(/\b(?:medium(?:\s+priority)?|med(?:\s+priority)?|normal|p2)\b/gi)) addPrio(2);
  if (consume(/\b(?:low(?:\s+priority)?|minor|p1)\b/gi)) addPrio(1);
  if (consume(/\b(?:no\s+priority|unprioritized|p0)\b/gi)) addPrio(0);
  if (priorities.length > 0) {
    priorities.sort((a, b) => b - a);
    filter.priorities = priorities;
    const names = priorities.map(p => (p === 3 ? "High" : p === 2 ? "Medium" : p === 1 ? "Low" : "None"));
    explain.push(`priority ${names.join(" or ")}`);
  }

  // 3. Schemas (built-in + board custom)
  const schemas: string[] = [];
  const addSchema = (id: string) => { if (!schemas.includes(id)) schemas.push(id); };
  for (const def of schemaRead.schemas) {
    const exactRe = new RegExp(`\\b${escapeRe(def.id)}\\b`, "gi");
    if (consume(exactRe)) addSchema(def.id);
  }
  if (consume(/\b(?:bugs?|defects?|regressions?)\b/gi)) addSchema("bug@1");
  if (consume(/\b(?:features?|enhancements?)\b/gi)) addSchema("feature@1");
  if (consume(/\b(?:security(?:\s+findings?)?|vulnerabilit(?:y|ies)|vulns?)\b/gi)) addSchema("security-finding@1");
  if (consume(/\b(?:follow-?ups?|followups?)\b/gi)) addSchema("followup@1");
  if (schemas.length > 0) {
    filter.schemas = schemas;
    explain.push(`type ${schemas.join(", ")}`);
  }

  // 4. Columns (match real board column names & roles)
  const columns: string[] = [];
  const colNames: string[] = [];
  const addCol = (id: string, name: string) => {
    if (!columns.includes(id)) {
      columns.push(id);
      colNames.push(name);
    }
  };
  for (const col of schemaRead.columns) {
    const nameRe = new RegExp(`\\b${escapeRe(col.name)}\\b`, "gi");
    const idRe = new RegExp(`\\b${escapeRe(col.id)}\\b`, "gi");
    if (consume(nameRe) || consume(idRe)) addCol(col.id, col.name);
  }
  if (consume(/\b(?:backlog|queued|planned|todo|to-do)\b/gi)) {
    const nextCol = schemaRead.columns.find(c => c.role === "next_up");
    if (nextCol) addCol(nextCol.id, nextCol.name);
  }
  if (consume(/\b(?:active|working|wip)\b/gi)) {
    const ipCol = schemaRead.columns.find(c => c.role === "in_progress");
    if (ipCol) addCol(ipCol.id, ipCol.name);
  }
  if (consume(/\b(?:completed|finished|shipped)\b/gi)) {
    const doneCol = schemaRead.columns.find(c => c.role === "done");
    if (doneCol) addCol(doneCol.id, doneCol.name);
  }
  if (columns.length > 0) {
    filter.columns = columns;
    explain.push(`in ${colNames.join(" or ")}`);
  }

  // 5. Provenance & createdVia
  const provenances: RoadmapProvenance[] = [];
  const createdVia: RoadmapCreatedVia[] = [];
  const addProv = (p: RoadmapProvenance) => { if (!provenances.includes(p)) provenances.push(p); };
  const addVia = (v: RoadmapCreatedVia) => { if (!createdVia.includes(v)) createdVia.push(v); };

  if (consume(/\b(?:auto-?review|review\s+capture)\b/gi)) addVia("auto-review");
  if (consume(/\b(?:auto-?handoff|handoff\s+capture)\b/gi)) addVia("auto-handoff");
  if (consume(/\b(?:coordinator|mcp-?coordinator)\b/gi)) addVia("mcp-coordinator");
  if (consume(/\b(?:mcp-?person)\b/gi)) addVia("mcp-person");
  if (consume(/\b(?:imported?|markdown\s+import)\b/gi)) { addVia("import"); addProv("external"); }
  if (consume(/\b(?:external|untrusted)\b/gi)) addProv("external");
  if (consume(/\b(?:agents?|bots?|automated|ai)\b/gi)) addProv("agent");
  if (consume(/\b(?:lead)\b/gi)) addProv("lead");
  if (consume(/\b(?:human|person|people|manual)\b/gi)) addProv("person");

  if (provenances.length > 0) {
    filter.provenances = provenances;
    explain.push(`origin ${provenances.join(", ")}`);
  }
  if (createdVia.length > 0) {
    filter.createdVia = createdVia;
    explain.push(`created via ${createdVia.join(", ")}`);
  }

  // 6. Relations, sub-items, due dates, linked tasks, archived
  if (consume(/\b(?:unblocked|not\s+blocked)\b/gi)) {
    filter.blocked = "unblocked";
    explain.push("not blocked");
  } else if (consume(/\b(?:blocked)\b/gi)) {
    filter.blocked = "only";
    explain.push("blocked");
  }

  if (consume(/\b(?:sub-?items?|sub-?tasks?|with\s+children)\b/gi)) {
    filter.hasSubItems = true;
    explain.push("has sub-items");
  }

  if (consume(/\b(?:overdue|past\s+due|late)\b/gi)) {
    filter.due = "overdue";
    explain.push("overdue");
  } else if (consume(/\b(?:due\s+this\s+week|due\s+soon|this\s+week)\b/gi)) {
    filter.due = "week";
    explain.push("due within 7 days");
  } else if (consume(/\b(?:no\s+due(?:\s+date)?|undated)\b/gi)) {
    filter.due = "none";
    explain.push("no due date");
  } else if (consume(/\b(?:with\s+due(?:\s+date)?|has\s+due(?:\s+date)?|dated)\b/gi)) {
    filter.due = "has";
    explain.push("has due date");
  }

  if (consume(/\b(?:unlinked|no\s+linked?\s+tasks?|not\s+promoted)\b/gi)) {
    filter.hasLinks = "none";
    explain.push("no linked tasks");
  } else if (consume(/\b(?:linked(?:\s+tasks?)?|promoted|has\s+tasks?)\b/gi)) {
    filter.hasLinks = "any";
    explain.push("linked to a task");
  }

  if (consume(/\b(?:archived|include\s+archived)\b/gi)) {
    filter.includeArchived = true;
    explain.push("including archived");
  }

  // 7. Visible projects (match by project name; never discloses hidden repos)
  for (const proj of schemaRead.allowedRepos) {
    const pRe = new RegExp(`\\b${escapeRe(proj.name)}\\b`, "gi");
    if (consume(pRe)) {
      filter.repo = proj.path;
      explain.push(`project ${proj.name}`);
      break;
    }
  }

  // 8. Residual keywords -> search text `q` (only if meaningful non-stop words remain)
  const residualWords = remaining
    .replace(/[^A-Za-z0-9._/-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(w => w.length >= 2 && !STOP_WORDS.has(w.toLowerCase()));

  const unrecognized: string[] = [];
  if (residualWords.length > 0 && explain.length === 0) {
    filter.q = residualWords.join(" ").slice(0, 120);
    explain.push(`matching "${filter.q}"`);
  } else if (residualWords.length > 0) {
    // Keep residual words both as text filter when few (<=3) and surface as unrecognized hints if long.
    if (residualWords.length <= 3) {
      filter.q = residualWords.join(" ").slice(0, 120);
      explain.push(`matching "${filter.q}"`);
    } else {
      unrecognized.push(...residualWords.slice(0, 8));
    }
  }

  // Compute exact viewer-scoped matchCount using readRoadmapBoard (read-only!)
  const board = readRoadmapBoard(store, access, now, {
    boardId,
    ...(filter.repo !== undefined ? { repo: filter.repo } : {}),
    ...(filter.columns !== undefined ? { columns: filter.columns } : {}),
    ...(filter.priorities !== undefined ? { priorities: filter.priorities } : {}),
    ...(filter.provenances !== undefined ? { provenances: filter.provenances } : {}),
    ...(filter.actor !== undefined ? { actor: filter.actor } : {}),
    ...(filter.createdVia !== undefined ? { createdVia: filter.createdVia } : {}),
    ...(filter.schemas !== undefined ? { schemas: filter.schemas } : {}),
    ...(filter.blocked !== undefined ? { blocked: filter.blocked } : {}),
    ...(filter.hasSubItems === true ? { hasSubItems: true } : {}),
    ...(filter.due !== undefined ? { due: filter.due } : {}),
    ...(filter.hasLinks === "any" || filter.hasLinks === "none" ? { hasLinks: filter.hasLinks } : {}),
    ...(labelPairs.length > 0 ? { where: labelPairs } : {}),
    ...(filter.q !== undefined ? { query: filter.q } : {}),
    ...(filter.includeArchived === true ? { includeArchived: true } : {}),
    perColumnLimit: 1,
  });

  const matchCount = board?.totalCount ?? 0;
  const explanation = explain.length > 0
    ? `Show items ${explain.join(" · ")} (${matchCount} matching).`
    : `No specific filters matched (${matchCount} items shown).`;

  return {
    version: 1,
    prompt,
    explanation,
    filter,
    matchCount,
    unrecognized,
  };
}
