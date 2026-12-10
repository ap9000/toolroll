/**
 * Preview-first Markdown import for Roadmap (plan §4 & §7 Slice 1B).
 *
 * Security & trust boundaries:
 * - Always previews without writing when called through `previewRoadmapImport`.
 * - `applyRoadmapImport` stamps immutable `created_via = 'import'` and `content_provenance = 'external'`
 *   on EVERY imported item so quarantine holds across edits, promotion, and revisions.
 * - Fails closed on secrets, control characters, disguised text, invalid schemas, or outside-ceiling repos.
 * - Strictly bounded: max 128 KiB input, max 50 items per import.
 */
import { createHash } from "node:crypto";
import { parseRoadmapLabel, validateRoadmapText } from "./contracts/roadmap.js";
import { canonicalProject } from "./project.js";
import { readRoadmapSchema, repoVisibleTo, type RoadmapViewerAccess } from "./roadmap-reads.js";
import { validateItemFieldsAgainstSchema } from "./roadmap-schemas.js";
import { createRoadmapItem, transactRoadmap, type RoadmapWriteContext, type RoadmapWriteError } from "./roadmap.js";
import {
  ROADMAP_GLOBAL_BOARD_ID,
  ROADMAP_LIMITS,
  type RoadmapColumnSummary,
  type RoadmapImportPreviewItem,
  type RoadmapImportPreviewRead,
  type RoadmapLabel,
  type RoadmapPriority,
} from "./roadmap-types.js";
import type { Store } from "./store.js";

export type RoadmapImportInput = {
  markdown: string;
  boardId?: string;
  repo?: string | null;
  columnId?: string;
  schemaId?: string;
  idempotencyKey?: string;
};

type ParsedCandidate = {
  title: string;
  body: string;
  columnId: string;
  priority: RoadmapPriority;
  labels: RoadmapLabel[];
  labelProblems: string[];
};

const PRIORITY_TOKEN_RE = /\[(p[0-3]|high|med|medium|low|none)\]/gi;
const HASH_LABEL_RE = /(?:^|\s)#([a-z0-9][a-z0-9._-]{0,31}(?:=[a-z0-9][a-z0-9._-]{0,31})?)(?=\s|$)/gi;

function matchColumnHeading(heading: string, columns: readonly RoadmapColumnSummary[]): string | null {
  const norm = heading.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  for (const c of columns) {
    if (c.name.toLowerCase() === norm || c.id.toLowerCase() === norm || c.role.replace(/_/g, " ") === norm) {
      return c.id;
    }
  }
  if (norm === "backlog" || norm === "todo" || norm === "to do" || norm === "planned") {
    return columns.find(c => c.role === "next_up")?.id ?? null;
  }
  if (norm === "shipped" || norm === "completed" || norm === "finished") {
    return columns.find(c => c.role === "done")?.id ?? null;
  }
  if (norm === "triage") {
    return columns.find(c => c.role === "inbox")?.id ?? null;
  }
  return null;
}

function parsePriorityAndLabels(rawTitle: string): { title: string; priority: RoadmapPriority; labels: RoadmapLabel[]; labelProblems: string[] } {
  let priority: RoadmapPriority = 0;
  let title = rawTitle.replace(PRIORITY_TOKEN_RE, (_whole, token: string) => {
    const t = token.toLowerCase();
    if (t === "p3" || t === "high") priority = 3;
    else if (t === "p2" || t === "med" || t === "medium") priority = 2;
    else if (t === "p1" || t === "low") priority = 1;
    else priority = 0;
    return " ";
  });

  const labels: RoadmapLabel[] = [];
  const labelProblems: string[] = [];
  const seen = new Set<string>();
  title = title.replace(HASH_LABEL_RE, (_whole, token: string) => {
    const parsed = parseRoadmapLabel(token);
    if (!parsed.ok) {
      labelProblems.push(parsed.message);
      return " ";
    }
    const key = `${parsed.label.k}=${parsed.label.v}`;
    if (!seen.has(key) && labels.length < ROADMAP_LIMITS.maxLabelsPerItem) {
      seen.add(key);
      labels.push(parsed.label);
    }
    return " ";
  });

  return { title: title.replace(/\s+/g, " ").trim(), priority, labels, labelProblems };
}

function parseCandidates(
  markdown: string,
  columns: readonly RoadmapColumnSummary[],
  defaultColumnId: string,
): { candidates: ParsedCandidate[]; warnings: string[] } {
  const warnings: string[] = [];
  const candidates: ParsedCandidate[] = [];
  const doneColId = columns.find(c => c.role === "done")?.id ?? defaultColumnId;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");

  let activeCol = defaultColumnId;
  let currentSection: { title: string; bodyLines: string[]; columnId: string } | null = null;
  let currentBullet: { title: string; bodyLines: string[]; columnId: string } | null = null;
  let inCodeFence = false;

  const pushParsed = (rawTitle: string, bodyLines: string[], columnId: string) => {
    if (candidates.length >= ROADMAP_LIMITS.maxImportItems) return;
    const { title, priority, labels, labelProblems } = parsePriorityAndLabels(rawTitle);
    const body = bodyLines.join("\n").trim();
    if (title === "" && body === "") return;
    candidates.push({ title: title || rawTitle.trim(), body, columnId, priority, labels, labelProblems });
  };

  const flushBullet = () => {
    if (currentBullet === null) return;
    pushParsed(currentBullet.title, currentBullet.bodyLines, currentBullet.columnId);
    currentBullet = null;
  };

  const flushSection = () => {
    if (currentSection === null) return;
    pushParsed(currentSection.title, currentSection.bodyLines, currentSection.columnId);
    currentSection = null;
  };

  let totalSeen = 0;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      if (currentBullet !== null) currentBullet.bodyLines.push(line);
      else if (currentSection !== null) currentSection.bodyLines.push(line);
      continue;
    }
    if (inCodeFence) {
      if (currentBullet !== null) currentBullet.bodyLines.push(line);
      else if (currentSection !== null) currentSection.bodyLines.push(line);
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch !== null) {
      flushBullet();
      flushSection();
      const headingText = headingMatch[2]!.trim();
      const colMatch = matchColumnHeading(headingText, columns);
      if (colMatch !== null) {
        activeCol = colMatch;
      } else if (headingMatch[1]!.length >= 2) {
        totalSeen += 1;
        currentSection = { title: headingText, bodyLines: [], columnId: activeCol };
      }
      continue;
    }

    const checklistMatch = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (checklistMatch !== null) {
      flushBullet();
      if (currentSection !== null && currentSection.bodyLines.every(l => l.trim() === "")) {
        // Section heading acted as a group header above bullets rather than an item itself.
        currentSection = null;
      } else {
        flushSection();
      }
      totalSeen += 1;
      const done = checklistMatch[1]!.toLowerCase() === "x";
      currentBullet = { title: checklistMatch[2]!.trim(), bodyLines: [], columnId: done ? doneColId : activeCol };
      continue;
    }

    const bulletMatch = /^[-*]\s+(.+)$/.exec(line);
    if (bulletMatch !== null) {
      flushBullet();
      if (currentSection !== null && currentSection.bodyLines.every(l => l.trim() === "")) {
        currentSection = null;
      } else {
        flushSection();
      }
      totalSeen += 1;
      currentBullet = { title: bulletMatch[1]!.trim(), bodyLines: [], columnId: activeCol };
      continue;
    }

    if (currentBullet !== null) {
      if (/^\s{2,}\S/.test(line) || (line.trim() === "" && currentBullet.bodyLines.length > 0)) {
        currentBullet.bodyLines.push(line.replace(/^\s{2}/, ""));
      } else if (line.trim() === "") {
        flushBullet();
      } else {
        currentBullet.bodyLines.push(line);
      }
      continue;
    }

    if (currentSection !== null) {
      currentSection.bodyLines.push(line);
    }
  }

  flushBullet();
  flushSection();

  if (totalSeen > ROADMAP_LIMITS.maxImportItems) {
    warnings.push(`Only the first ${ROADMAP_LIMITS.maxImportItems} items are included in one import (found ${totalSeen}).`);
  }
  if (candidates.length === 0) {
    warnings.push("No Roadmap items were found. Use bullet items (- [ ] Title) or ## Headings.");
  }
  return { candidates, warnings };
}

function buildImportPreview(
  store: Store,
  access: RoadmapViewerAccess,
  input: RoadmapImportInput,
): { ok: true; preview: RoadmapImportPreviewRead } | RoadmapWriteError {
  if (typeof input.markdown !== "string" || input.markdown.trim() === "") {
    return { ok: false, status: 400, error: "empty", message: "Paste or choose a Markdown file before importing." };
  }
  if (Buffer.byteLength(input.markdown, "utf8") > ROADMAP_LIMITS.maxImportBytes) {
    return { ok: false, status: 400, error: "too-long", message: `Markdown import is limited to ${ROADMAP_LIMITS.maxImportBytes.toLocaleString("en-US")} bytes.` };
  }
  const boardId = input.boardId?.trim() || ROADMAP_GLOBAL_BOARD_ID;
  const schemaRead = readRoadmapSchema(store, access, { boardId });
  if (schemaRead === null) {
    return { ok: false, status: 404, error: "unknown-board", message: `Board ${boardId} was not found.` };
  }

  let canonicalRepo: string | null = schemaRead.board.repo;
  if (canonicalRepo === null && input.repo !== undefined && input.repo !== null && input.repo.trim() !== "") {
    const resolved = canonicalProject(input.repo.trim());
    if (resolved === null) return { ok: false, status: 400, error: "bad-repo", message: "That project folder does not exist." };
    if (!repoVisibleTo(access, resolved)) return { ok: false, status: 403, error: "outside-ceiling", message: "That project is outside your access." };
    canonicalRepo = resolved;
  } else if (canonicalRepo === null && access.repos !== null && access.includeUnscoped !== true) {
    return { ok: false, status: 403, error: "repo-required", message: "Pick one of your projects before importing." };
  }

  const defaultColId = input.columnId && schemaRead.columns.some(c => c.id === input.columnId)
    ? input.columnId
    : schemaRead.board.agentInboxColumnId;
  const schemaId = input.schemaId?.trim() || "item@1";
  const colNameById = new Map(schemaRead.columns.map(c => [c.id, c.name]));

  const { candidates, warnings } = parseCandidates(input.markdown, schemaRead.columns, defaultColId);
  const items: RoadmapImportPreviewItem[] = candidates.map((cand, index) => {
    let problem: string | null = null;
    const tp = validateRoadmapText("Title", cand.title, { maxChars: ROADMAP_LIMITS.title, multiline: false });
    if (tp !== null) problem = tp.message;
    if (problem === null && cand.body !== "") {
      const bp = validateRoadmapText("Description", cand.body, { maxChars: ROADMAP_LIMITS.body, maxBytes: ROADMAP_LIMITS.bodyBytes, multiline: true, allowEmpty: true });
      if (bp !== null) problem = bp.message;
    }
    if (problem === null && cand.labelProblems.length > 0) {
      problem = cand.labelProblems[0]!;
    }
    if (problem === null) {
      const sv = validateItemFieldsAgainstSchema(schemaId, schemaRead.schemas, {}, { mode: "create" });
      if (!sv.ok) problem = sv.message;
    }
    return {
      index: index + 1,
      title: cand.title,
      body: cand.body,
      columnId: cand.columnId,
      columnName: colNameById.get(cand.columnId) ?? cand.columnId,
      priority: cand.priority,
      labels: cand.labels,
      schemaId,
      valid: problem === null,
      problem,
    };
  });

  const validCount = items.filter(i => i.valid).length;
  const invalidCount = items.length - validCount;
  if (invalidCount > 0) {
    warnings.push(`${invalidCount} item${invalidCount === 1 ? "" : "s"} failed validation and must be fixed before importing.`);
  }

  return {
    ok: true,
    preview: {
      version: 1,
      boardId,
      repo: canonicalRepo,
      applied: false,
      items,
      validCount,
      invalidCount,
      createdIds: [],
      warnings,
    },
  };
}

/** Strictly read-only Markdown import preview. */
export function previewRoadmapImport(
  store: Store,
  access: RoadmapViewerAccess,
  input: RoadmapImportInput,
): { ok: true; items: RoadmapImportPreviewItem[]; validCount: number; invalidCount: number; warnings: string[]; preview: RoadmapImportPreviewRead } | RoadmapWriteError {
  const built = buildImportPreview(store, access, input);
  if (!built.ok) return built;
  return {
    ok: true,
    items: built.preview.items,
    validCount: built.preview.validCount,
    invalidCount: built.preview.invalidCount,
    warnings: built.preview.warnings,
    preview: built.preview,
  };
}

/**
 * Atomically apply a validated Markdown import.
 * Always stamps `created_via = 'import'` and `content_provenance = 'external'` (monotonic quarantine).
 */
export function applyRoadmapImport(
  store: Store,
  ctx: RoadmapWriteContext,
  input: RoadmapImportInput,
): { ok: true; createdIds: string[]; preview: RoadmapImportPreviewRead } | RoadmapWriteError {
  if (ctx.role !== "approver" || ctx.actor.agent !== null) {
    return { ok: false, status: 403, error: "approver-required", message: "Only an approver can import Markdown into the Roadmap." };
  }
  const access: RoadmapViewerAccess = {
    person: ctx.actor.person,
    repos: ctx.repos,
    includeUnscoped: ctx.includeUnscoped,
    canEdit: true,
  };
  const built = buildImportPreview(store, access, input);
  if (!built.ok) return built;
  const { preview } = built;
  if (preview.items.length === 0) {
    return { ok: false, status: 400, error: "empty-import", message: "No Roadmap items were found in that Markdown." };
  }
  if (preview.invalidCount > 0) {
    const firstBad = preview.items.find(i => !i.valid)!;
    return { ok: false, status: 400, error: "invalid-import", message: `Item #${firstBad.index}: ${firstBad.problem}` };
  }

  const importCtx: RoadmapWriteContext = {
    ...ctx,
    createdVia: "import",
    provenance: "external",
  };

  const baseKey = input.idempotencyKey?.trim() || null;
  if (baseKey !== null) {
    const keyProb = validateRoadmapText("Idempotency key", baseKey, { maxChars: 200, multiline: false });
    if (keyProb !== null) return { ok: false, status: 400, error: keyProb.reason, message: keyProb.message };
  }

  return transactRoadmap(store, () => {
    const createdIds: string[] = [];
    for (const item of preview.items) {
      const itemKey = baseKey === null
        ? undefined
        : `imp:${createHash("sha256").update(`${baseKey}:${item.index}`).digest("hex").slice(0, 24)}`;
      const res = createRoadmapItem(store, importCtx, {
        boardId: preview.boardId,
        columnId: item.columnId,
        repo: preview.repo,
        schemaId: item.schemaId,
        title: item.title,
        body: item.body,
        priority: item.priority,
        labels: item.labels,
        ...(itemKey !== undefined ? { idempotencyKey: itemKey } : {}),
      });
      if (!res.ok) return res;
      if (res.itemId !== null) createdIds.push(res.itemId);
    }
    return {
      ok: true as const,
      createdIds,
      preview: {
        ...preview,
        applied: true,
        createdIds,
      },
    };
  });
}
