/**
 * `toolroll roadmap …`: manage Roadmap boards, items, labels, dependencies, comments,
 * links, zero-poll WAL event waits, and stale-safe promotion to Toolroll tasks.
 *
 * All reads and writes delegate directly to the shared TS service (`src/roadmap.ts` and
 * `src/roadmap-reads.ts`) so validation, secret scanning, quarantine, cross-project
 * visibility, idempotency, and event logging match the web console and Engine API.
 */
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { CheckLevel } from "./check-levels.js";
import { isCheckLevel } from "./check-levels.js";
import { envelopeJson } from "./envelope.js";
import { currentLocalOwner, localActNow, LOCAL_OWNER_LAPSED } from "./local-owner.js";
import { verifyApproverByPassword } from "./principal.js";
import {
  readRoadmapBoard,
  readRoadmapEvents,
  readRoadmapItemDetail,
  readRoadmapSchema,
  type RoadmapViewerAccess,
} from "./roadmap-reads.js";
import {
  addRoadmapComment,
  createRoadmapItem,
  linkRoadmapTask,
  moveRoadmapItem,
  mutateRoadmapDep,
  mutateRoadmapLabels,
  previewRoadmapPromote,
  promoteRoadmapItem,
  splitProjectBoard,
  updateRoadmapConfig,
  updateRoadmapItem,
  waitForRoadmapEvents,
  type RoadmapWriteContext,
} from "./roadmap.js";
import { applyRoadmapImport, previewRoadmapImport } from "./roadmap-import.js";
import {
  ROADMAP_GLOBAL_BOARD_ID,
  type RoadmapPriority,
  type RoadmapTaskRelation,
} from "./roadmap-types.js";
import { localOwnerBinding, type Store } from "./store.js";
import { passwordFreeOwner } from "./task-outcome-cli.js";

const EXIT = { ok: 0, failed: 1, usage: 2, refused: 3 } as const;

const json = { name: "json", takesValue: false, meaning: "answer with one machine envelope on stdout" } as const;
const db = { name: "db", takesValue: true, meaning: "path to the database file (defaults to the installation's)" } as const;
const key = { name: "key", takesValue: true, meaning: "idempotency key — retry with the same key to get the first answer back" } as const;
const asFlag = { name: "as", takesValue: true, meaning: "the approver making the change (default: the remembered login)" } as const;
const tokenFlag = { name: "token", takesValue: true, meaning: "that approver's password" } as const;
const boardFlag = { name: "board", takesValue: true, meaning: "roadmap board id (default: global)" } as const;
const repoFlag = { name: "repo", takesValue: true, meaning: "project repository path" } as const;
const columnFlag = { name: "column", takesValue: true, meaning: "column id (inbox, next_up, in_progress, done, or custom)" } as const;
const whereFlag = { name: "where", takesValue: true, meaning: "filter by key=value label (repeatable)" } as const;
const readBase = [json, db] as const;
const writeBase = [json, db, asFlag, tokenFlag] as const;
const keyedWriteBase = [json, db, key, asFlag, tokenFlag] as const;

export const ROADMAP_DESCRIPTORS = [
  {
    action: "schema",
    synopsis: "print board columns, allowed repos, built-in/custom schemas, label convention, and limits",
    mutation: "none" as const,
    flags: [...readBase, boardFlag],
  },
  {
    action: "list",
    synopsis: "list roadmap items grouped by column, bounded and filtered to visible projects",
    mutation: "none" as const,
    flags: [
      ...readBase,
      boardFlag,
      columnFlag,
      repoFlag,
      whereFlag,
      { name: "q", takesValue: true, meaning: "substring filter across title, id, and labels" },
      { name: "archived", takesValue: false, meaning: "include archived items" },
      { name: "limit", takesValue: true, meaning: "items per column (1..20)" },
    ],
  },
  {
    action: "show",
    synopsis: "show one roadmap item with body, sub-items, dependencies, linked tasks, comments, and activity",
    mutation: "none" as const,
    positionals: ["id"] as const,
    flags: [...readBase],
  },
  {
    action: "events",
    synopsis: "read ordered roadmap events since a sequence number",
    mutation: "none" as const,
    flags: [
      ...readBase,
      boardFlag,
      { name: "since", takesValue: true, meaning: "return events with seq greater than this integer (default: 0)" },
      columnFlag,
      whereFlag,
      { name: "limit", takesValue: true, meaning: "maximum events to return (1..100)" },
    ],
  },
  {
    action: "wait",
    synopsis: "wait without polling for the next matching roadmap event; exits 3 on timeout",
    mutation: "none" as const,
    flags: [
      ...readBase,
      boardFlag,
      { name: "since", takesValue: true, meaning: "wait for events with seq greater than this integer (default: 0)" },
      columnFlag,
      whereFlag,
      { name: "timeout", takesValue: true, meaning: "timeout in seconds (0..300, default: 300)" },
    ],
  },
  {
    action: "add",
    synopsis: "add an item to the roadmap",
    mutation: "keyed" as const,
    positionals: ["title"] as const,
    flags: [
      ...keyedWriteBase,
      boardFlag,
      columnFlag,
      repoFlag,
      { name: "body", takesValue: true, meaning: "optional Markdown description (untrusted data)" },
      { name: "priority", takesValue: true, meaning: "priority 0 (none) to 3 (high)" },
      { name: "label", takesValue: true, meaning: "key=value label (repeatable; bare word becomes tag=<word>)" },
      { name: "due", takesValue: true, meaning: "due date (YYYY-MM-DD or ISO-8601 timestamp)" },
      { name: "parent", takesValue: true, meaning: "parent roadmap item id (rm-<n>) for a 1-level sub-item" },
      { name: "schema", takesValue: true, meaning: "schema id (default: item@1)" },
      { name: "field", takesValue: true, meaning: "typed schema field key=value (repeatable)" },
      { name: "fields-json", takesValue: true, meaning: "JSON object of typed schema fields" },
    ],
  },
  {
    action: "move",
    synopsis: "move an item to a column and optional position",
    mutation: "identity-idempotent" as const,
    positionals: ["id"] as const,
    flags: [
      ...writeBase,
      { name: "to", takesValue: true, meaning: "destination column id" },
      { name: "before", takesValue: true, meaning: "place before this sibling item id (rm-<n>)" },
      { name: "after", takesValue: true, meaning: "place after this sibling item id (rm-<n>)" },
    ],
  },
  {
    action: "label",
    synopsis: "add or remove key=value labels on an item",
    mutation: "identity-idempotent" as const,
    positionals: ["id"] as const,
    flags: [
      ...writeBase,
      { name: "add", takesValue: true, meaning: "label to add (repeatable)" },
      { name: "remove", takesValue: true, meaning: "label to remove (repeatable)" },
    ],
  },
  {
    action: "dep",
    synopsis: "add or remove a blocks/relates dependency between two items",
    mutation: "identity-idempotent" as const,
    positionals: ["id"] as const,
    flags: [
      ...writeBase,
      { name: "blocks", takesValue: true, meaning: "target item id (rm-<n>) that this item blocks" },
      { name: "relates", takesValue: true, meaning: "target item id (rm-<n>) related to this item" },
      { name: "remove", takesValue: false, meaning: "remove the dependency instead of adding it" },
    ],
  },
  {
    action: "comment",
    synopsis: "post a comment on a roadmap item",
    mutation: "keyed" as const,
    positionals: ["id", "body"] as const,
    flags: [...keyedWriteBase],
  },
  {
    action: "archive",
    synopsis: "archive a roadmap item (reversible with restore)",
    mutation: "identity-idempotent" as const,
    positionals: ["id"] as const,
    flags: [
      ...writeBase,
      { name: "reason", takesValue: true, meaning: "optional reason for archiving" },
    ],
  },
  {
    action: "restore",
    synopsis: "restore an archived roadmap item",
    mutation: "identity-idempotent" as const,
    positionals: ["id"] as const,
    flags: [...writeBase],
  },
  {
    action: "link",
    synopsis: "link or unlink an existing Toolroll task on a roadmap item",
    mutation: "identity-idempotent" as const,
    positionals: ["id", "task"] as const,
    flags: [
      ...writeBase,
      { name: "relation", takesValue: true, meaning: "promoted, follow-up, or related (default: related)" },
      { name: "unlink", takesValue: false, meaning: "remove the link instead of adding it" },
    ],
  },
  {
    action: "promote",
    synopsis: "preview or commit turning a roadmap item into a Toolroll task (previews until --yes)",
    mutation: "keyed" as const,
    positionals: ["id"] as const,
    flags: [
      ...keyedWriteBase,
      repoFlag,
      { name: "title", takesValue: true, meaning: "override the filed task title" },
      { name: "goal", takesValue: true, meaning: "override the filed task goal" },
      { name: "planning", takesValue: true, meaning: "auto, required, or skip" },
      { name: "deliverable", takesValue: true, meaning: "branch or report" },
      { name: "checks", takesValue: true, meaning: "full, quick, or off" },
      { name: "allow-additional", takesValue: false, meaning: "confirm filing another task when one is already linked" },
      { name: "digest", takesValue: true, meaning: "bind --yes to a specific preview proposalDigest" },
      { name: "yes", takesValue: false, meaning: "create the task from the preview" },
    ],
  },
  {
    action: "config",
    synopsis: "update roadmap board settings (name, agent inbox column, or status sync)",
    mutation: "unkeyed" as const,
    audience: "operator" as const,
    flags: [
      json,
      db,
      asFlag,
      tokenFlag,
      boardFlag,
      { name: "name", takesValue: true, meaning: "board display name" },
      { name: "inbox", takesValue: true, meaning: "column id where agent-filed items land" },
      { name: "status-sync", takesValue: true, meaning: "on or off" },
    ],
  },
  {
    action: "import",
    synopsis: "preview or import Roadmap items from a local Markdown file (previews until --yes)",
    mutation: "keyed" as const,
    audience: "operator" as const,
    positionals: ["file"] as const,
    flags: [
      ...keyedWriteBase,
      boardFlag,
      columnFlag,
      repoFlag,
      { name: "schema", takesValue: true, meaning: "schema id for imported items (default: item@1)" },
      { name: "yes", takesValue: false, meaning: "apply the previewed import (stamped external)" },
    ],
  },
  {
    action: "split",
    synopsis: "split one project's items onto its own Roadmap board",
    mutation: "unkeyed" as const,
    audience: "operator" as const,
    flags: [
      ...writeBase,
      repoFlag,
      { name: "name", takesValue: true, meaning: "optional display name for the new project board" },
    ],
  },
] as const;

/** `roadmap label` reads `--remove <k=v>` as a value where globally (and in `roadmap dep`) `--remove` is a switch. */
export const ROADMAP_LABEL_VALUE_FLAGS: ReadonlySet<string> = new Set(["remove"]);

type RoadmapRemoteCaller = {
  account: string;
  capability: "read" | "act";
  source: "api" | "mcp";
  unrestricted: boolean;
  allows: (repo: string) => boolean;
};

export type RoadmapCliContext = {
  store: Store;
  write: (line: string) => void;
  json: boolean;
  clock: () => Date;
  credentials: { name: string; token: string } | null;
  projects: readonly string[];
  remote: RoadmapRemoteCaller | null;
  /** Authenticated Grok Bot principal when invoked with `--as grok` / `TOOLROLL_AS=grok`. */
  grok?: { account: string; projects: readonly string[] | null } | null;
};

type Flags = Map<string, string | true>;

function text(flags: Flags, name: string): string | null {
  const v = flags.get(name);
  return typeof v === "string" ? v : null;
}

function repeated(flags: Flags, name: string): string[] {
  const v = flags.get(name);
  if (typeof v !== "string") return [];
  return v.split("\n").map(s => s.trim()).filter(Boolean);
}

function parseWhereList(raws: readonly string[]): { ok: true; pairs: { k: string; v: string }[] } | { ok: false; message: string } {
  const pairs: { k: string; v: string }[] = [];
  for (const raw of raws) {
    const eq = raw.indexOf("=");
    if (eq === -1) {
      const v = raw.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(v)) return { ok: false, message: `Invalid label filter "${raw}". Use key=value.` };
      pairs.push({ k: "tag", v });
    } else {
      const k = raw.slice(0, eq).trim().toLowerCase();
      const v = raw.slice(eq + 1).trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(k) || !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(v)) {
        return { ok: false, message: `Invalid label filter "${raw}". Use lowercase key=value.` };
      }
      pairs.push({ k, v });
    }
  }
  return { ok: true, pairs };
}

function resolveRepoArg(given: string | null, projects: readonly string[]): string | null {
  if (given === null) return null;
  const trimmed = given.trim();
  if (trimmed === "") return null;
  const resolved = resolve(trimmed);
  return projects.find(p => p === trimmed || p === resolved) ?? resolved;
}

function priorityText(p: RoadmapPriority): string {
  return p === 3 ? "high" : p === 2 ? "med" : p === 1 ? "low" : "none";
}

function normalizeDueArg(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return `${trimmed}T00:00:00.000Z`;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function exitForStatus(status: number): number {
  if (status === 400 || status === 422) return EXIT.usage;
  if (status >= 500) return EXIT.failed;
  return EXIT.refused;
}

function columnDisplayName(store: Store, columnId: string): string {
  const row = store.handle.prepare("SELECT name FROM roadmap_column WHERE id = ?").get(columnId) as { name: string } | undefined;
  return row?.name ?? columnId;
}

function readLocalMarkdownFile(pathArg: string): { ok: true; text: string } | { ok: false; message: string } {
  const resolved = resolve(pathArg);
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    return { ok: false, message: `Could not read Markdown file "${pathArg}".` };
  }
  if (!stat.isFile()) {
    return { ok: false, message: `"${pathArg}" is not a regular file (symlinks and directories are refused).` };
  }
  if (stat.size > 128 * 1024) {
    return { ok: false, message: `Markdown file exceeds the 128 KiB import limit.` };
  }
  try {
    return { ok: true, text: readFileSync(resolved, "utf8") };
  } catch {
    return { ok: false, message: `Could not read Markdown file "${pathArg}".` };
  }
}

function parseItemFields(
  store: Store,
  access: RoadmapViewerAccess,
  boardId: string | undefined,
  schemaId: string | undefined,
  fieldsJsonRaw: string | null,
  fieldPairs: readonly string[],
): { ok: true; fields: Record<string, string | number> | undefined } | { ok: false; message: string } {
  if (fieldsJsonRaw === null && fieldPairs.length === 0) return { ok: true, fields: undefined };
  const fields: Record<string, string | number> = {};
  if (fieldsJsonRaw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(fieldsJsonRaw);
    } catch {
      return { ok: false, message: "--fields-json must be valid JSON." };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, message: "--fields-json must be a JSON object of key/value fields." };
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== "string" && (typeof v !== "number" || !Number.isFinite(v))) {
        return { ok: false, message: `Field "${k}" in --fields-json must be a string or finite number.` };
      }
      fields[k] = v;
    }
  }
  if (fieldPairs.length > 0) {
    const schemaInfo = readRoadmapSchema(store, access, { boardId: boardId ?? ROADMAP_GLOBAL_BOARD_ID });
    const targetDef = schemaInfo?.schemas.find(s => s.id === (schemaId ?? "item@1"));
    const numberFields = new Set(targetDef?.fields.filter(f => f.kind === "number").map(f => f.name) ?? []);
    for (const raw of fieldPairs) {
      const eq = raw.indexOf("=");
      if (eq <= 0) return { ok: false, message: `Invalid --field "${raw}". Use key=value.` };
      const k = raw.slice(0, eq).trim();
      const val = raw.slice(eq + 1).trim();
      if (!k) return { ok: false, message: `Invalid --field "${raw}". Use key=value.` };
      if (numberFields.has(k) && /^-?\d+(?:\.\d+)?$/.test(val)) {
        const n = Number(val);
        fields[k] = Number.isFinite(n) ? n : val;
      } else {
        fields[k] = val;
      }
    }
  }
  return { ok: true, fields };
}

function resolveWriteAuth(
  action: string,
  context: RoadmapCliContext,
): { ok: true; ctx: RoadmapWriteContext; viewer: RoadmapViewerAccess } | { ok: false; reason: string; message: string } {
  const { store, projects, remote } = context;
  const now = context.clock();
  const requiredAct = action === "promote" ? "file-task" : "roadmap-manage";

  // 0. Grok Bot credential (`--as grok` / `TOOLROLL_AS=grok`): Inbox-only `roadmap add`, agent provenance & quotas.
  if (context.grok != null) {
    if (action !== "add") {
      return { ok: false, reason: "grok-forbidden", message: `Grok Bot cannot run \`roadmap ${action}\`. Only read and adding items to Inbox are allowed.` };
    }
    const acct = store.accountOf(context.grok.account);
    if (acct === null || acct.revokedAt !== null || acct.role !== "approver") {
      return { ok: false, reason: "unauthenticated", message: "The account behind this Grok Bot credential can no longer file roadmap items." };
    }
    const allowed = acct.projects;
    const repos = allowed === null ? null : [...allowed];
    const includeUnscoped = allowed === null;
    const ctx: RoadmapWriteContext = {
      actor: { person: context.grok.account, agent: "Grok Bot" },
      role: "approver",
      repos,
      includeUnscoped,
      createdVia: "lead",
      provenance: "agent",
      now,
    };
    return {
      ok: true,
      ctx,
      viewer: { person: context.grok.account, repos, includeUnscoped, canEdit: false, canPromote: false },
    };
  }

  // 1. Terminal local-owner invocation (runAsLocalOwner).
  if (currentLocalOwner() !== null) {
    const owner = localActNow(store, requiredAct);
    if (owner === null) return { ok: false, reason: "local-owner", message: LOCAL_OWNER_LAPSED };
    const acct = store.accountOf(owner.account);
    if (acct === null || acct.role !== "approver") {
      return { ok: false, reason: "viewer-read-only", message: "Only an approver can change the roadmap." };
    }
    const allowed = acct.projects;
    const repos = allowed === null ? null : [...allowed];
    const includeUnscoped = allowed === null;
    const ctx: RoadmapWriteContext = {
      actor: { person: owner.account, agent: null },
      role: "approver",
      repos,
      includeUnscoped,
      createdVia: "cli",
      provenance: "person",
      now,
    };
    return {
      ok: true,
      ctx,
      viewer: { person: owner.account, repos, includeUnscoped, canEdit: true, canPromote: true },
    };
  }

  // 2. Remote API token invocation (runOperateAs).
  if (remote !== null) {
    if (remote.capability !== "act") {
      return { ok: false, reason: "viewer-read-only", message: "This API token is read-only and cannot change the roadmap." };
    }
    const acct = store.accountOf(remote.account);
    if (acct === null || acct.role !== "approver") {
      return { ok: false, reason: "viewer-read-only", message: "Only an approver can change the roadmap." };
    }
    const repos = remote.unrestricted ? null : [...projects];
    const fromMcp = remote.source === "mcp";
    const ctx: RoadmapWriteContext = {
      actor: { person: remote.account, agent: fromMcp ? "mcp-person" : null },
      role: "approver",
      repos,
      includeUnscoped: remote.unrestricted,
      createdVia: fromMcp ? "mcp-person" : "cli",
      // An item and its task aren't a person's own words when a remote session wrote or changed them, whoever's sign-in it holds.
      provenance: "agent",
      now,
    };
    return {
      ok: true,
      ctx,
      viewer: { person: remote.account, repos, includeUnscoped: remote.unrestricted, canEdit: true, canPromote: true },
    };
  }

  // 3. Explicit credentials (--as / --token or remembered login).
  if (context.credentials !== null) {
    const acting = context.credentials;
    const reachable = projects.filter(one => store.accountCanAccess(acting.name, one));
    const verified = verifyApproverByPassword(store, acting.name, acting.token, reachable);
    if (!verified.ok) {
      return { ok: false, reason: "unauthenticated", message: "That name and password are not an approver's. Nothing was changed." };
    }
    const allowed = store.accountOf(verified.who.name)?.projects ?? null;
    const repos = allowed === null ? null : [...allowed];
    const includeUnscoped = allowed === null;
    const ctx: RoadmapWriteContext = {
      actor: { person: verified.who.name, agent: null },
      role: "approver",
      repos,
      includeUnscoped,
      createdVia: "cli",
      provenance: "person",
      now,
    };
    return {
      ok: true,
      ctx,
      viewer: { person: verified.who.name, repos, includeUnscoped, canEdit: true, canPromote: true },
    };
  }

  // 4. Local laptop with local mode on and no password set yet (password-free owner).
  if (passwordFreeOwner(store)) {
    const binding = localOwnerBinding(store);
    if (binding !== null) {
      const ctx: RoadmapWriteContext = {
        actor: { person: binding.account, agent: null },
        role: "approver",
        repos: null,
        includeUnscoped: true,
        createdVia: "cli",
        provenance: "person",
        now,
      };
      return {
        ok: true,
        ctx,
        viewer: { person: binding.account, repos: null, includeUnscoped: true, canEdit: true, canPromote: true },
      };
    }
  }

  return {
    ok: false,
    reason: "unauthenticated",
    message: "Changing the roadmap needs an approver: sign in with `toolroll up`, use local mode, or pass `--as <you> --token <your password>`.",
  };
}

export async function runRoadmapCommand(
  positional: readonly string[],
  flags: Flags,
  context: RoadmapCliContext,
): Promise<number> {
  const action = positional[0] ?? "list";
  const command = `roadmap ${action}`;
  const args = positional.length === 0 ? [] : positional.slice(1);
  const fail = (reason: string, message: string, code: number = EXIT.refused, extra: Record<string, unknown> = {}) => {
    context.write(context.json ? envelopeJson({ ok: false, command, reason, message, ...extra }) : message);
    return code;
  };
  const ok = (result: Record<string, unknown>, lines: string[]) => {
    context.write(context.json ? envelopeJson({ ok: true, command, ...result }) : lines.join("\n"));
    return EXIT.ok;
  };

  const descriptor = ROADMAP_DESCRIPTORS.find(one => one.action === action);
  if (descriptor === undefined) {
    return fail("usage", `Use \`toolroll roadmap ${ROADMAP_DESCRIPTORS.map(one => one.action).join(" | ")}\`.`, EXIT.usage);
  }
  if (flags.has("help")) {
    const flagHelp = descriptor.flags.map(f => `  --${f.name}${f.takesValue ? " <value>" : ""}  ${f.meaning}`);
    return ok({ action, synopsis: descriptor.synopsis, flags: descriptor.flags }, [
      `toolroll roadmap ${action} — ${descriptor.synopsis}`,
      ...flagHelp,
    ]);
  }
  const knownFlags = new Set<string>(descriptor.flags.map(one => one.name));
  for (const name of flags.keys()) {
    if (!knownFlags.has(name)) return fail("usage", `--${name} is not a \`roadmap ${action}\` option.`, EXIT.usage);
  }

  const { store, projects, remote } = context;
  const now = context.clock();
  const readAccess: RoadmapViewerAccess = context.grok != null
    ? {
        person: context.grok.account,
        repos: context.grok.projects === null ? null : [...context.grok.projects],
        includeUnscoped: context.grok.projects === null,
        canEdit: false,
        canPromote: false,
      }
    : remote !== null
      ? { person: remote.account, repos: remote.unrestricted ? null : [...projects], includeUnscoped: remote.unrestricted, canEdit: false, canPromote: false }
      : { person: "local", repos: null, includeUnscoped: true, canEdit: false, canPromote: false };

  if (context.grok != null && !["schema", "list", "show", "add"].includes(action)) {
    return fail("grok-forbidden", `Grok Bot cannot run \`roadmap ${action}\`. Only schema, list, show, and add (to Inbox) are allowed.`, EXIT.refused);
  }

  // ---- Reads --------------------------------------------------------------------------------------------------------

  if (action === "schema") {
    const boardId = text(flags, "board") ?? ROADMAP_GLOBAL_BOARD_ID;
    const schema = readRoadmapSchema(store, readAccess, { boardId });
    if (schema === null) return fail("unknown-board", `Board ${boardId} was not found.`, EXIT.refused);
    return ok({ schema }, [
      `Board: ${schema.board.name} (${schema.board.id}) · agent inbox: ${schema.board.agentInboxColumnId}`,
      `Columns: ${schema.columns.map(c => `${c.id} (${c.name})`).join(", ")}`,
      `Schemas: ${schema.schemas.map(s => s.id).join(", ")}`,
      `Labels: ${schema.labelConvention}`,
    ]);
  }

  if (action === "list") {
    const boardId = text(flags, "board") ?? ROADMAP_GLOBAL_BOARD_ID;
    const columnId = text(flags, "column");
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const q = text(flags, "q");
    const includeArchived = flags.has("archived");
    const limitRaw = text(flags, "limit");
    let perColumnLimit: number | undefined;
    if (limitRaw !== null) {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1 || n > 20) return fail("usage", "--limit must be a whole number from 1 to 20.", EXIT.usage);
      perColumnLimit = n;
    }
    const parsedWhere = parseWhereList(repeated(flags, "where"));
    if (!parsedWhere.ok) return fail("usage", parsedWhere.message, EXIT.usage);

    const board = readRoadmapBoard(store, readAccess, now, {
      boardId,
      ...(columnId !== null ? { columnId } : {}),
      ...(repo !== null ? { repo } : {}),
      ...(q !== null ? { query: q } : {}),
      ...(parsedWhere.pairs.length > 0 ? { where: parsedWhere.pairs } : {}),
      ...(includeArchived ? { includeArchived: true } : {}),
      ...(perColumnLimit !== undefined ? { perColumnLimit } : {}),
    });
    if (board === null) return fail("unknown-board", `Board ${boardId} was not found.`, EXIT.refused);
    const lines: string[] = [];
    if (board.totalCount === 0) {
      lines.push("No roadmap items yet. Add one with `toolroll roadmap add \"<title>\"`.");
    } else {
      for (const col of board.columns) {
        if (columnId !== null && col.id !== columnId) continue;
        lines.push(`${col.name} (${col.totalCount})`);
        for (const item of col.items) {
          const labels = item.labels.map(l => `${l.k}=${l.v}`).join(" ");
          const meta = [priorityText(item.priority), item.projectName ?? "", labels].filter(Boolean).join(" · ");
          lines.push(`  ${item.id}  ${item.title}${meta ? `  [${meta}]` : ""}`);
        }
      }
    }
    return ok({ board }, lines);
  }

  if (action === "show") {
    const id = args[0];
    if (!id) return fail("usage", "Use `toolroll roadmap show <rm-id>`.", EXIT.usage);
    const detail = readRoadmapItemDetail(store, readAccess, now, id);
    if (detail === null) return fail("not-found", `Roadmap item ${id} was not found.`, EXIT.refused);
    const it = detail.item;
    const colName = columnDisplayName(store, it.columnId);
    const lines = [
      `${it.id}  ${it.title}`,
      `Column: ${colName} · Priority: ${priorityText(it.priority)} · Schema: ${it.schemaId} · Origin: ${it.createdVia} (${it.contentProvenance})`,
      ...(it.projectName ? [`Project: ${it.projectName} (${it.repo})`] : []),
      ...(it.allLabels.length > 0 ? [`Labels: ${it.allLabels.map(l => `${l.k}=${l.v}`).join(", ")}`] : []),
      ...(Object.keys(it.fields).length > 0 ? [`Fields: ${Object.entries(it.fields).map(([k, v]) => `${k}=${v}`).join(", ")}`] : []),
      ...(it.allLinkedTasks.length > 0 ? [`Tasks: ${it.allLinkedTasks.map(t => `${t.taskId} (${t.statusWord})`).join(", ")}`] : []),
      ...(it.body ? ["", it.body] : []),
    ];
    return ok({ detail }, lines);
  }

  if (action === "events") {
    const boardId = text(flags, "board") ?? ROADMAP_GLOBAL_BOARD_ID;
    const sinceRaw = text(flags, "since");
    const since = sinceRaw === null ? 0 : Number(sinceRaw);
    if (!Number.isInteger(since) || since < 0) return fail("usage", "--since must be a non-negative integer.", EXIT.usage);
    const limitRaw = text(flags, "limit");
    const limit = limitRaw === null ? 50 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail("usage", "--limit must be a whole number from 1 to 100.", EXIT.usage);
    const columnId = text(flags, "column");
    const parsedWhere = parseWhereList(repeated(flags, "where"));
    if (!parsedWhere.ok) return fail("usage", parsedWhere.message, EXIT.usage);

    const res = readRoadmapEvents(store, readAccess, {
      boardId,
      since,
      limit,
      ...(columnId !== null ? { columnId } : {}),
      ...(parsedWhere.pairs.length > 0 ? { where: parsedWhere.pairs } : {}),
    });
    const lines = res.events.length === 0
      ? [`No roadmap events after seq ${since} (latest: ${res.latestSeq}).`]
      : res.events.map(e => `#${e.seq}  ${e.createdAt}  ${e.kind}  ${e.itemId ?? "-"}  ${e.actor.agent ? `${e.actor.agent} via ${e.actor.person}` : e.actor.person}`);
    return ok({ boardId: res.boardId, events: res.events, latestSeq: res.latestSeq }, lines);
  }

  if (action === "wait") {
    const boardId = text(flags, "board") ?? ROADMAP_GLOBAL_BOARD_ID;
    const sinceRaw = text(flags, "since");
    const since = sinceRaw === null ? 0 : Number(sinceRaw);
    if (!Number.isInteger(since) || since < 0) return fail("usage", "--since must be a non-negative integer.", EXIT.usage);
    const timeoutRaw = text(flags, "timeout");
    const timeoutSec = timeoutRaw === null ? 300 : Number(timeoutRaw);
    if (!Number.isFinite(timeoutSec) || timeoutSec < 0 || timeoutSec > 300) {
      return fail("usage", "--timeout must be a number of seconds between 0 and 300.", EXIT.usage);
    }
    const columnId = text(flags, "column");
    const parsedWhere = parseWhereList(repeated(flags, "where"));
    if (!parsedWhere.ok) return fail("usage", parsedWhere.message, EXIT.usage);

    const waited = await waitForRoadmapEvents(store, readAccess, {
      boardId,
      since,
      ...(columnId !== null ? { columnId } : {}),
      ...(parsedWhere.pairs.length > 0 ? { where: parsedWhere.pairs } : {}),
      timeoutMs: Math.round(timeoutSec * 1000),
    });
    if (!waited.ok) {
      return fail("timeout", `No matching roadmap event arrived within ${timeoutSec}s (latest seq ${waited.latestSeq}).`, EXIT.refused, { latestSeq: waited.latestSeq });
    }
    const lines = waited.events.map(e => `#${e.seq}  ${e.kind}  ${e.itemId ?? "-"}`);
    return ok({ boardId, events: waited.events, latestSeq: waited.latestSeq }, lines);
  }

  // ---- Promote and import previews work read-only; every commit and write requires approver authority ---------------

  if (action === "import" && !flags.has("yes")) {
    if (remote?.source === "mcp") {
      return fail("agent-forbidden", "Agents cannot import Markdown files into the Roadmap.", EXIT.refused);
    }
    const fileArg = args[0];
    if (!fileArg) return fail("usage", "Use `toolroll roadmap import <file.md> [--repo <path>] [--yes]`.", EXIT.usage);
    const loaded = readLocalMarkdownFile(fileArg);
    if (!loaded.ok) return fail("usage", loaded.message, EXIT.usage);
    const boardId = text(flags, "board") ?? undefined;
    const columnId = text(flags, "column") ?? undefined;
    const schemaId = text(flags, "schema") ?? undefined;
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const prev = previewRoadmapImport(store, readAccess, {
      markdown: loaded.text,
      ...(boardId !== undefined ? { boardId } : {}),
      ...(columnId !== undefined ? { columnId } : {}),
      ...(schemaId !== undefined ? { schemaId } : {}),
      ...(repo !== null ? { repo } : {}),
    });
    if (!prev.ok) return fail(prev.error, prev.message, exitForStatus(prev.status));
    const lines = [
      `Import preview: ${prev.validCount} valid, ${prev.invalidCount} invalid item(s) for board ${prev.preview.boardId}`,
      ...prev.items.map(i => `  ${i.valid ? "+" : "!"} #${i.index} [${columnDisplayName(store, i.columnId)}] ${i.title}${i.problem ? ` — ${i.problem}` : ""}`),
      ...prev.warnings.map(w => `  Note: ${w}`),
      "",
      "Nothing was created. Re-run with --yes to import these items (stamped external provenance).",
    ];
    return ok({ applied: false, preview: prev.preview }, lines);
  }

  if (action === "promote" && !flags.has("yes")) {
    const id = args[0];
    if (!id) return fail("usage", "Use `toolroll roadmap promote <rm-id> [--repo <path>] [--yes]`.", EXIT.usage);
    const planningRaw = text(flags, "planning");
    if (planningRaw !== null && planningRaw !== "auto" && planningRaw !== "required" && planningRaw !== "skip") {
      return fail("usage", "--planning must be auto, required, or skip.", EXIT.usage);
    }
    const delivRaw = text(flags, "deliverable");
    if (delivRaw !== null && delivRaw !== "branch" && delivRaw !== "report") {
      return fail("usage", "--deliverable must be branch or report.", EXIT.usage);
    }
    const checksRaw = text(flags, "checks");
    if (checksRaw !== null && !isCheckLevel(checksRaw)) {
      return fail("usage", "--checks must be full, quick, or off.", EXIT.usage);
    }
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const titleArg = text(flags, "title");
    const goalArg = text(flags, "goal");
    const prev = previewRoadmapPromote(store, readAccess, id, {
      ...(repo !== null ? { repo } : {}),
      ...(titleArg !== null ? { title: titleArg } : {}),
      ...(goalArg !== null ? { goal: goalArg } : {}),
      ...(planningRaw !== null ? { planning: planningRaw } : {}),
      ...(delivRaw !== null ? { deliverable: delivRaw } : {}),
      ...(checksRaw !== null ? { checks: checksRaw as CheckLevel } : {}),
      ...(flags.has("allow-additional") ? { allowAdditionalTask: true } : {}),
    });
    if (!prev.ok) return fail(prev.error, prev.message, exitForStatus(prev.status));
    const p = prev.preview;
    return ok({ applied: false, preview: p }, [
      `Preview: turn ${p.itemId} (v${p.itemVersion}) into a task`,
      `  Title: ${p.title}`,
      `  Project: ${p.repo ?? "(choose with --repo <path>)"}`,
      `  Digest: ${p.proposalDigest}`,
      ...(p.quarantined ? ["  Quarantined: agent or external text — explicit approval required before running."] : []),
      ...(p.requiresAdditionalAck ? [`  Already linked to: ${p.existingTaskIds.join(", ")} (pass --allow-additional to file another).`] : []),
      "",
      `Nothing was created. Re-run with --yes --digest ${p.proposalDigest} to create this task.`,
    ]);
  }

  // Agents over Person MCP may only add to Inbox and label items; never move, promote, configure, archive, split, or import.
  if (remote?.source === "mcp" && action !== "add" && action !== "label") {
    return fail("agent-forbidden", `Agents cannot run \`roadmap ${action}\`. Only read, add (to Inbox), and label are available over MCP.`, EXIT.refused);
  }

  const auth = resolveWriteAuth(action, context);
  if (!auth.ok) return fail(auth.reason, auth.message, EXIT.refused);
  const { ctx, viewer } = auth;
  const idempotencyKey = text(flags, "key") ?? undefined;

  if (action === "add") {
    const title = args.join(" ").trim();
    if (!title) return fail("usage", "Use `toolroll roadmap add <title>`.", EXIT.usage);
    const prioRaw = text(flags, "priority");
    let priority: RoadmapPriority | undefined;
    if (prioRaw !== null) {
      const n = Number(prioRaw);
      if (!Number.isInteger(n) || n < 0 || n > 3) return fail("usage", "--priority must be 0, 1, 2, or 3.", EXIT.usage);
      priority = n as RoadmapPriority;
    }
    const dueRaw = text(flags, "due");
    let dueAt: string | undefined;
    if (dueRaw !== null) {
      const normalized = normalizeDueArg(dueRaw);
      if (normalized === null) return fail("usage", "--due must be YYYY-MM-DD or an ISO-8601 date.", EXIT.usage);
      dueAt = normalized;
    }
    const boardId = text(flags, "board") ?? undefined;
    const columnId = text(flags, "column") ?? undefined;
    const body = text(flags, "body") ?? undefined;
    const parentItemId = text(flags, "parent") ?? undefined;
    const schemaId = text(flags, "schema") ?? undefined;
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const labels = repeated(flags, "label");
    const parsedFields = parseItemFields(store, viewer, boardId, schemaId, text(flags, "fields-json"), repeated(flags, "field"));
    if (!parsedFields.ok) return fail("usage", parsedFields.message, EXIT.usage);

    const res = createRoadmapItem(store, ctx, {
      title,
      ...(boardId !== undefined ? { boardId } : {}),
      ...(columnId !== undefined ? { columnId } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(repo !== null ? { repo } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(dueAt !== undefined ? { dueAt } : {}),
      ...(parentItemId !== undefined ? { parentItemId } : {}),
      ...(schemaId !== undefined ? { schemaId } : {}),
      ...(parsedFields.fields !== undefined ? { fields: parsedFields.fields } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    if (!res.ok) {
      const extra: Record<string, unknown> = {
        ...(res.retryAfterSec !== undefined ? { retryAfterSec: res.retryAfterSec } : {}),
        ...(res.limit !== undefined ? { limit: res.limit } : {}),
        ...(res.current !== undefined ? { current: res.current } : {}),
      };
      return fail(res.error, res.message, exitForStatus(res.status), extra);
    }
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq, replayed: res.replayed }, [
      res.replayed ? `Replayed ${res.itemId} (already created with this key).` : `Added ${res.itemId}: ${title}`,
    ]);
  }

  if (action === "move") {
    const id = args[0];
    const to = text(flags, "to");
    if (!id || !to) return fail("usage", "Use `toolroll roadmap move <rm-id> --to <column>`.", EXIT.usage);
    const beforeItemId = text(flags, "before");
    const afterItemId = text(flags, "after");
    const res = moveRoadmapItem(store, ctx, id, {
      columnId: to,
      ...(beforeItemId !== null ? { beforeItemId } : {}),
      ...(afterItemId !== null ? { afterItemId } : {}),
    });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    const colName = columnDisplayName(store, to);
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq, columnId: to, columnName: colName }, [
      `Moved ${res.itemId} to ${colName}.`,
    ]);
  }

  if (action === "label") {
    const id = args[0];
    if (!id) return fail("usage", "Use `toolroll roadmap label <rm-id> [--add k=v] [--remove k=v]`.", EXIT.usage);
    const add = repeated(flags, "add");
    const remove = repeated(flags, "remove");
    if (add.length === 0 && remove.length === 0) return fail("usage", "Pass at least one --add or --remove label.", EXIT.usage);
    const res = mutateRoadmapLabels(store, ctx, id, {
      ...(add.length > 0 ? { add } : {}),
      ...(remove.length > 0 ? { remove } : {}),
    });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq }, [
      `Updated labels on ${res.itemId}.`,
    ]);
  }

  if (action === "dep") {
    const id = args[0];
    const blocks = text(flags, "blocks");
    const relates = text(flags, "relates");
    if (!id || (blocks === null && relates === null) || (blocks !== null && relates !== null)) {
      return fail("usage", "Use `toolroll roadmap dep <rm-id> (--blocks <rm-id> | --relates <rm-id>) [--remove]`.", EXIT.usage);
    }
    const kind = blocks !== null ? "blocks" : "relates";
    const targetItemId = blocks ?? relates!;
    const depAction = flags.has("remove") ? "remove" : "add";
    const res = mutateRoadmapDep(store, ctx, id, { action: depAction, kind, targetItemId });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq }, [
      depAction === "remove" ? `Removed ${kind} ${targetItemId} from ${res.itemId}.` : `${res.itemId} ${kind} ${targetItemId}.`,
    ]);
  }

  if (action === "comment") {
    const id = args[0];
    const body = args.slice(1).join(" ").trim();
    if (!id || !body) return fail("usage", "Use `toolroll roadmap comment <rm-id> <body>`.", EXIT.usage);
    const res = addRoadmapComment(store, ctx, id, {
      body,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq, replayed: res.replayed }, [
      res.replayed ? `Replayed comment on ${res.itemId}.` : `Commented on ${res.itemId}.`,
    ]);
  }

  if (action === "archive" || action === "restore") {
    const id = args[0];
    if (!id) return fail("usage", `Use \`toolroll roadmap ${action} <rm-id>\`.`, EXIT.usage);
    const reason = text(flags, "reason");
    const res = updateRoadmapItem(store, ctx, id, {
      archived: action === "archive",
      ...(action === "archive" && reason !== null ? { archiveReason: reason } : {}),
    });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    return ok({ itemId: res.itemId, itemVersion: res.itemVersion, seq: res.seq }, [
      action === "archive" ? `Archived ${res.itemId}.` : `Restored ${res.itemId}.`,
    ]);
  }

  if (action === "link") {
    const id = args[0];
    const taskId = args[1];
    if (!id || !taskId) return fail("usage", "Use `toolroll roadmap link <rm-id> <task-id> [--relation promoted|follow-up|related] [--unlink]`.", EXIT.usage);
    const relRaw = text(flags, "relation");
    if (relRaw !== null && relRaw !== "promoted" && relRaw !== "follow-up" && relRaw !== "related") {
      return fail("usage", "--relation must be promoted, follow-up, or related.", EXIT.usage);
    }
    const linkAction = flags.has("unlink") ? "unlink" : "link";
    const res = linkRoadmapTask(store, ctx, id, {
      action: linkAction,
      taskId,
      ...(relRaw !== null ? { relation: relRaw as RoadmapTaskRelation } : {}),
    });
    if (!res.ok) return fail(res.error, res.message, exitForStatus(res.status));
    return ok({ itemId: res.itemId, taskId, seq: res.seq }, [
      linkAction === "unlink" ? `Unlinked ${taskId} from ${res.itemId}.` : `Linked ${taskId} to ${res.itemId}.`,
    ]);
  }

  if (action === "promote") {
    const id = args[0];
    if (!id) return fail("usage", "Use `toolroll roadmap promote <rm-id> --yes [--repo <path>]`.", EXIT.usage);
    const planningRaw = text(flags, "planning");
    if (planningRaw !== null && planningRaw !== "auto" && planningRaw !== "required" && planningRaw !== "skip") {
      return fail("usage", "--planning must be auto, required, or skip.", EXIT.usage);
    }
    const delivRaw = text(flags, "deliverable");
    if (delivRaw !== null && delivRaw !== "branch" && delivRaw !== "report") {
      return fail("usage", "--deliverable must be branch or report.", EXIT.usage);
    }
    const checksRaw = text(flags, "checks");
    if (checksRaw !== null && !isCheckLevel(checksRaw)) {
      return fail("usage", "--checks must be full, quick, or off.", EXIT.usage);
    }
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const titleArg = text(flags, "title");
    const goalArg = text(flags, "goal");
    const prev = previewRoadmapPromote(store, viewer, id, {
      ...(repo !== null ? { repo } : {}),
      ...(titleArg !== null ? { title: titleArg } : {}),
      ...(goalArg !== null ? { goal: goalArg } : {}),
      ...(planningRaw !== null ? { planning: planningRaw } : {}),
      ...(delivRaw !== null ? { deliverable: delivRaw } : {}),
      ...(checksRaw !== null ? { checks: checksRaw as CheckLevel } : {}),
      ...(flags.has("allow-additional") ? { allowAdditionalTask: true } : {}),
    });
    if (!prev.ok) return fail(prev.error, prev.message, exitForStatus(prev.status));
    const p = prev.preview;
    if (p.repo === null) return fail("missing-repo", "Choose a project with --repo <path> before creating a task.", EXIT.usage);
    const givenDigest = text(flags, "digest");
    if (givenDigest !== null && idempotencyKey === undefined && givenDigest !== p.proposalDigest) {
      return fail("stale-proposal", "This item changed since the preview. Re-run without --yes to inspect the latest proposal.", EXIT.refused, {
        expectedDigest: p.proposalDigest,
      });
    }
    const promoted = promoteRoadmapItem(store, ctx, id, {
      itemVersion: p.itemVersion,
      proposalDigest: givenDigest ?? p.proposalDigest,
      repo: p.repo,
      title: p.title,
      goal: p.goal,
      outOfScope: p.outOfScope,
      touches: p.touches,
      acceptance: p.acceptance,
      planning: p.planning,
      deliverable: p.deliverable,
      checks: p.checks,
      allowAdditionalTask: p.allowAdditionalTask,
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
      ...(idempotencyKey !== undefined && givenDigest === null ? { allowVersionAgnosticReplay: true } : {}),
    });
    if (!promoted.ok) return fail(promoted.error, promoted.message, exitForStatus(promoted.status));
    return ok({
      applied: true,
      itemId: promoted.itemId,
      taskId: promoted.taskId,
      taskHref: promoted.taskHref,
      replayed: promoted.replayed,
    }, [
      promoted.replayed
        ? `Replayed promotion of ${promoted.itemId} -> task ${promoted.taskId}.`
        : `Created task ${promoted.taskId} from ${promoted.itemId}.`,
    ]);
  }

  if (action === "import") {
    const fileArg = args[0];
    if (!fileArg) return fail("usage", "Use `toolroll roadmap import <file.md> --yes [--repo <path>]`.", EXIT.usage);
    const loaded = readLocalMarkdownFile(fileArg);
    if (!loaded.ok) return fail("usage", loaded.message, EXIT.usage);
    const boardId = text(flags, "board") ?? undefined;
    const columnId = text(flags, "column") ?? undefined;
    const schemaId = text(flags, "schema") ?? undefined;
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    const applied = applyRoadmapImport(store, ctx, {
      markdown: loaded.text,
      ...(boardId !== undefined ? { boardId } : {}),
      ...(columnId !== undefined ? { columnId } : {}),
      ...(schemaId !== undefined ? { schemaId } : {}),
      ...(repo !== null ? { repo } : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });
    if (!applied.ok) return fail(applied.error, applied.message, exitForStatus(applied.status));
    return ok({ applied: true, createdIds: applied.createdIds, preview: applied.preview }, [
      `Imported ${applied.createdIds.length} Roadmap item(s): ${applied.createdIds.join(", ")}`,
    ]);
  }

  if (action === "split") {
    const repo = resolveRepoArg(text(flags, "repo"), projects);
    if (repo === null) return fail("usage", "Use `toolroll roadmap split --repo <path> [--name <name>]`.", EXIT.usage);
    const name = text(flags, "name") ?? undefined;
    const split = splitProjectBoard(store, ctx, {
      repo,
      ...(name !== undefined ? { name } : {}),
    });
    if (!split.ok) return fail(split.error, split.message, exitForStatus(split.status));
    return ok({ boardId: split.boardId, name: split.name, repo: split.repo, movedItems: split.movedItems, alreadyExisted: split.alreadyExisted }, [
      split.alreadyExisted
        ? `Project board "${split.name}" (${split.boardId}) already existed; moved ${split.movedItems} remaining item(s).`
        : `Split project board "${split.name}" (${split.boardId}); moved ${split.movedItems} item(s).`,
    ]);
  }

  // action === "config"
  const boardId = text(flags, "board") ?? ROADMAP_GLOBAL_BOARD_ID;
  const name = text(flags, "name") ?? undefined;
  const inbox = text(flags, "inbox") ?? undefined;
  const syncRaw = text(flags, "status-sync");
  let statusSync: boolean | undefined;
  if (syncRaw !== null) {
    if (syncRaw !== "on" && syncRaw !== "off") return fail("usage", "--status-sync must be on or off.", EXIT.usage);
    statusSync = syncRaw === "on";
  }
  if (name === undefined && inbox === undefined && statusSync === undefined) {
    return fail("usage", "Pass at least one of --name, --inbox, or --status-sync on|off.", EXIT.usage);
  }
  const updated = updateRoadmapConfig(store, ctx, {
    boardId,
    ...(name !== undefined ? { name } : {}),
    ...(inbox !== undefined ? { agentInboxColumnId: inbox } : {}),
    ...(statusSync !== undefined ? { statusSync } : {}),
  });
  if (!updated.ok) return fail(updated.error, updated.message, exitForStatus(updated.status));
  return ok({ boardId, updated: true }, [`Updated Roadmap board ${boardId}.`]);
}
