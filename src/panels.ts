/**
 * Declarative read-only TUI panels (~/.toolroll/panels.toml, overrideable via TOOLROLL_PANELS_FILE).
 *
 * Security model:
 * - Strictly read-only: NO arbitrary shell execution from panels.toml (not even for "command-snapshot",
 *   which reads a pre-written JSON snapshot file).
 * - File sources are capped at 64 KiB, must resolve to regular UTF-8 JSON files inside allowed roots
 *   (home directory or connected repositories), refuse symlinks escaping those roots, and refuse secret
 *   files/folders (.env, .ssh, .aws, .gnupg, private keys, credentials, etc.).
 * - URL sources allow only https:// or loopback http://127.0.0.1 / [::1] / localhost with no credentials,
 *   no redirects, a short timeout, and a 64 KiB body cap.
 * - All rendered labels, titles, subtitles, values, and errors are cleaned and scrubbed via
 *   scanForSecrets + liveSecretHit + sensitive key checks.
 * - Normalized card tones are strictly "neutral" | "live" | "good" | "bad" (no warning colour: DESIGN.md, status glyphs).
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { scanForSecrets } from "./evidence.js";
import { cleanLiveText, liveSecretHit } from "./live-records.js";

const PANEL_KINDS = ["json-file", "status-url", "command-snapshot"] as const;
type PanelKind = (typeof PANEL_KINDS)[number];

/** Strictly four tones — no warning colour. */
export const PANEL_TONES = ["neutral", "live", "good", "bad"] as const;
export type PanelTone = (typeof PANEL_TONES)[number];

type PanelRow = {
  label: string;
  value: string;
};

export type PanelCard = {
  id: string;
  title: string;
  subtitle?: string;
  tone: PanelTone;
  rows: PanelRow[];
  updatedAt: string;
};

export type PanelDefinition = {
  id: string;
  title: string;
  kind: PanelKind;
  source: string;
  refreshSeconds: number;
  columns?: string[];
  project?: string;
};

export type PanelSnapshot = {
  id: string;
  title: string;
  kind: PanelKind;
  source: string;
  refreshSeconds: number;
  columns?: string[];
  project?: string;
  ok: boolean;
  cards: PanelCard[];
  error?: string;
  updatedAt: string;
};

export type PanelsReadOptions = {
  file?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  repos?: readonly string[];
  allowedRoots?: readonly string[];
  now?: Date;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  project?: string;
  id?: string;
  /** When set, panels scoped to a project outside this set are omitted. */
  visibleProjects?: readonly string[] | null;
};

const PANEL_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
export const MAX_PANEL_BYTES = 64 * 1024;
const MAX_PANELS = 32;
const MAX_CARDS_PER_PANEL = 32;
const MAX_ROWS_PER_CARD = 24;
const MAX_COLUMNS = 16;
const DEFAULT_REFRESH_SECONDS = 30;
const MIN_REFRESH_SECONDS = 5;
const MAX_REFRESH_SECONDS = 3600;
const DEFAULT_FETCH_TIMEOUT_MS = 5_000;
const MAX_FIELD_CHARS = 160;
const REDACTED = "[redacted]";

const FORBIDDEN_EXEC_KEYS = new Set(["command", "cmd", "shell", "exec", "script", "argv", "args", "run"]);

const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".gcloud",
  "keychains",
  "secrets",
]);

const SECRET_SUBPATHS = [
  `${sep}.config${sep}gh${sep}`,
  `${sep}.config${sep}gcloud${sep}`,
  `${sep}.toolroll${sep}secrets${sep}`,
  `${sep}etc${sep}shadow`,
  `${sep}etc${sep}passwd`,
];

const SECRET_FILE_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /^authorized_keys$/i,
  /^known_hosts$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^credentials(?:\.[a-z0-9_-]+)?$/i,
  /^master\.key$/i,
  /^shadow$/i,
  /^passwd$/i,
];

const SENSITIVE_KEY_PATTERN =
  /(?:^|[_\-.])(?:pass(?:word|wd)?|secret|token|api[_-]?key|apikey|authorization|auth|bearer|credentials?|private[_-]?key|access[_-]?key|session(?:[_-]?(?:id|key|token))?|cookie|client[_-]?secret)(?:$|[_\-.])/i;

/** Resolve the declarative panels TOML path (~/.toolroll/panels.toml or TOOLROLL_PANELS_FILE). */
function panelsFilePath(options?: { file?: string; env?: NodeJS.ProcessEnv; home?: string }): string {
  if (options?.file !== undefined && options.file.trim() !== "") return resolve(options.file.trim());
  const env = options?.env ?? process.env;
  const override = env["TOOLROLL_PANELS_FILE"]?.trim();
  if (override !== undefined && override !== "") return resolve(override);
  const home = options?.home ?? env["HOME"] ?? homedir();
  return join(home, ".toolroll", "panels.toml");
}

/** Clamp refreshSeconds into [5, 3600], defaulting to 30. */
export function clampRefreshSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_REFRESH_SECONDS;
  const rounded = Math.trunc(value);
  if (rounded < MIN_REFRESH_SECONDS) return MIN_REFRESH_SECONDS;
  if (rounded > MAX_REFRESH_SECONDS) return MAX_REFRESH_SECONDS;
  return rounded;
}

/** Slugify any free text (e.g., filename stem) into a valid panel id (`[a-z0-9_-]{1,48}`). */
function slugifyPanelId(input: string): string {
  const stem = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return stem === "" ? "panel" : stem;
}

/** Normalize any tone/status indicator into one of the four allowed tones (never a warning colour). */
export function normalizePanelTone(raw: unknown): PanelTone {
  if (typeof raw === "boolean") return raw ? "good" : "bad";
  if (typeof raw !== "string") return "neutral";
  const value = raw.trim().toLowerCase();
  if (value === "live" || value === "running" || value === "active" || value === "streaming" || value === "building" || value === "in_progress" || value === "in-progress") {
    return "live";
  }
  if (value === "good" || value === "ok" || value === "pass" || value === "passed" || value === "passing" || value === "green" || value === "healthy" || value === "ready" || value === "done" || value === "success" || value === "succeeded" || value === "up") {
    return "good";
  }
  if (value === "bad" || value === "error" || value === "err" || value === "fail" || value === "failed" || value === "failing" || value === "red" || value === "down" || value === "critical" || value === "broken" || value === "offline" || value === "unhealthy") {
    return "bad";
  }
  // Explicitly fold warn/warning/caution colours/idle/unknown into neutral (no warning colour).
  return "neutral";
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key.trim());
}

/** Clean terminal control characters and redact any secret-shaped text. */
function scrubPanelText(raw: string, keyHint?: string): string {
  const cleaned = cleanLiveText(raw).replace(/\s+/g, " ").trim();
  if (cleaned === "") return "";
  if (keyHint !== undefined && isSensitiveKey(keyHint)) return REDACTED;
  if (scanForSecrets(cleaned).length > 0 || liveSecretHit(cleaned)) return REDACTED;
  if (keyHint !== undefined && liveSecretHit(`${keyHint}: ${cleaned}`)) return REDACTED;
  return cleaned.length > MAX_FIELD_CHARS ? `${cleaned.slice(0, MAX_FIELD_CHARS - 1)}…` : cleaned;
}

/** Check whether a path points to a secret/sensitive file or folder (.env, .ssh, .aws, etc.). */
export function isSecretPath(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (lower === "/etc/passwd" || lower === "/etc/shadow" || lower.startsWith("/proc/") || lower.startsWith("/sys/") || lower.startsWith("/dev/")) {
    return true;
  }
  const segments = normalized.split("/").filter(Boolean);
  for (const seg of segments) {
    if (SECRET_DIR_SEGMENTS.has(seg.toLowerCase())) return true;
  }
  const sysNorm = candidatePath.toLowerCase();
  for (const sub of SECRET_SUBPATHS) {
    if (sysNorm.includes(sub.toLowerCase())) return true;
  }
  const base = basename(normalized);
  for (const pattern of SECRET_FILE_PATTERNS) {
    if (pattern.test(base)) return true;
  }
  return false;
}

/** Validate a status-url source: https:// or loopback http://127.0.0.1 / [::1] / localhost only, no credentials. */
export function validateStatusUrl(source: string): { ok: true; url: URL } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(source);
  } catch {
    return { ok: false, error: "Invalid URL for status-url panel." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "Credentials in status-url are not allowed." };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (parsed.protocol === "http:") {
    if (!isLoopback) {
      return { ok: false, error: "Plain http:// status-url panels are restricted to loopback (127.0.0.1, ::1, localhost)." };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, error: `Unsupported URL protocol ${parsed.protocol} for status-url panel.` };
  }
  // Block cloud metadata / link-local / unspecified addresses.
  if (
    host === "0.0.0.0" ||
    host === "::" ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, error: "Blocked metadata or link-local host in status-url." };
  }
  return { ok: true, url: parsed };
}

// ---- Zero-dependency safe TOML subset parser & serializer --------------------------------------------------------

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlString(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return { ok: true, value: trimmed.slice(1, -1) };
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    let out = "";
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      const ch = trimmed[i]!;
      if (ch === "\\") {
        i += 1;
        if (i >= trimmed.length - 1) return { ok: false, error: "Unterminated escape sequence" };
        const esc = trimmed[i]!;
        if (esc === '"') out += '"';
        else if (esc === "\\") out += "\\";
        else if (esc === "n") out += "\n";
        else if (esc === "r") out += "\r";
        else if (esc === "t") out += "\t";
        else return { ok: false, error: `Unsupported escape \\${esc}` };
      } else {
        out += ch;
      }
    }
    return { ok: true, value: out };
  }
  return { ok: false, error: "Expected a quoted string" };
}

function parseTomlStringArray(raw: string): { ok: true; value: string[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return { ok: false, error: "Expected an array like [\"a\", \"b\"]" };
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return { ok: true, value: [] };
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    const quote = inner[i]!;
    if (quote !== '"' && quote !== "'") return { ok: false, error: "Array elements must be quoted strings" };
    let end = i + 1;
    let escaped = false;
    while (end < inner.length) {
      const ch = inner[end]!;
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        break;
      }
      end += 1;
    }
    if (end >= inner.length) return { ok: false, error: "Unterminated string inside array" };
    const parsed = parseTomlString(inner.slice(i, end + 1));
    if (!parsed.ok) return parsed;
    items.push(parsed.value);
    i = end + 1;
    while (i < inner.length && /\s/.test(inner[i]!)) i += 1;
    if (i < inner.length && inner[i] !== ",") return { ok: false, error: "Expected comma between array items" };
  }
  return { ok: true, value: items };
}

function escapeTomlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t")}"`;
}

export type ParsePanelsResult = {
  panels: PanelDefinition[];
  errors: string[];
};

/** Parse and validate panels.toml content into PanelDefinition entries. */
export function parsePanelsToml(text: string): ParsePanelsResult {
  if (Buffer.byteLength(text, "utf8") > MAX_PANEL_BYTES) {
    return { panels: [], errors: [`panels.toml exceeds ${MAX_PANEL_BYTES} bytes.`] };
  }
  const rawSections: Array<{ line: number; fields: Map<string, { raw: string; line: number }>; errors: string[] }> = [];
  const errors: string[] = [];
  let current: { line: number; fields: Map<string, { raw: string; line: number }>; errors: string[] } | null = null;

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const cleaned = stripTomlComment(lines[idx]!).trim();
    if (cleaned === "") continue;
    if (cleaned.startsWith("[")) {
      if (cleaned === "[[panel]]") {
        if (rawSections.length >= MAX_PANELS) {
          errors.push(`Line ${lineNo}: exceeds maximum of ${MAX_PANELS} panels.`);
          current = null;
          continue;
        }
        current = { line: lineNo, fields: new Map(), errors: [] };
        rawSections.push(current);
        continue;
      }
      errors.push(`Line ${lineNo}: unsupported section ${cleaned}; only [[panel]] is allowed.`);
      current = null;
      continue;
    }
    if (current === null) {
      errors.push(`Line ${lineNo}: key outside [[panel]] section.`);
      continue;
    }
    const eq = cleaned.indexOf("=");
    if (eq <= 0) {
      current.errors.push(`Line ${lineNo}: expected key = value.`);
      continue;
    }
    const key = cleaned.slice(0, eq).trim();
    const val = cleaned.slice(eq + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      current.errors.push(`Line ${lineNo}: invalid key "${key}".`);
      continue;
    }
    if (FORBIDDEN_EXEC_KEYS.has(key.toLowerCase())) {
      current.errors.push(`Line ${lineNo}: "${key}" is not allowed (declarative panels are strictly read-only and never execute commands).`);
      continue;
    }
    current.fields.set(key, { raw: val, line: lineNo });
  }

  const panels: PanelDefinition[] = [];
  const seenIds = new Set<string>();

  for (const section of rawSections) {
    const sectionErrors: string[] = [...section.errors];
    const readStr = (key: string, required: boolean): string | undefined => {
      const entry = section.fields.get(key);
      if (entry === undefined) {
        if (required) sectionErrors.push(`Panel at line ${section.line}: missing required key "${key}".`);
        return undefined;
      }
      const parsed = parseTomlString(entry.raw);
      if (!parsed.ok) {
        sectionErrors.push(`Line ${entry.line}: ${key}: ${parsed.error}.`);
        return undefined;
      }
      return parsed.value;
    };

    const id = readStr("id", true);
    const title = readStr("title", true);
    const kindRaw = readStr("kind", true);
    const source = readStr("source", true);
    const project = readStr("project", false);

    if (id !== undefined) {
      if (!PANEL_ID_PATTERN.test(id)) {
        sectionErrors.push(`Panel at line ${section.line}: id "${id}" must match [a-z0-9_-]{1,48}.`);
      } else if (seenIds.has(id)) {
        sectionErrors.push(`Panel at line ${section.line}: duplicate panel id "${id}".`);
      }
    }

    if (title !== undefined && title.trim() === "") {
      sectionErrors.push(`Panel at line ${section.line}: title must not be empty.`);
    }

    let kind: PanelKind | undefined;
    if (kindRaw !== undefined) {
      if ((PANEL_KINDS as readonly string[]).includes(kindRaw)) {
        kind = kindRaw as PanelKind;
      } else {
        sectionErrors.push(`Panel at line ${section.line}: kind must be one of ${PANEL_KINDS.join(", ")}.`);
      }
    }

    if (source !== undefined && source.trim() === "") {
      sectionErrors.push(`Panel at line ${section.line}: source must not be empty.`);
    } else if (source !== undefined && kind === "status-url") {
      const checked = validateStatusUrl(source.trim());
      if (!checked.ok) sectionErrors.push(`Panel at line ${section.line}: ${checked.error}`);
    } else if (source !== undefined && (kind === "json-file" || kind === "command-snapshot")) {
      if (isSecretPath(source.trim())) {
        sectionErrors.push(`Panel at line ${section.line}: refused secret or sensitive file path.`);
      }
    }

    let refreshSeconds = DEFAULT_REFRESH_SECONDS;
    const refreshEntry = section.fields.get("refreshSeconds") ?? section.fields.get("refresh_seconds");
    if (refreshEntry !== undefined) {
      if (!/^-?\d+$/.test(refreshEntry.raw)) {
        sectionErrors.push(`Line ${refreshEntry.line}: refreshSeconds must be an integer.`);
      } else {
        refreshSeconds = clampRefreshSeconds(Number(refreshEntry.raw));
      }
    }

    let columns: string[] | undefined;
    const colEntry = section.fields.get("columns");
    if (colEntry !== undefined) {
      const parsedCols = parseTomlStringArray(colEntry.raw);
      if (!parsedCols.ok) {
        sectionErrors.push(`Line ${colEntry.line}: columns: ${parsedCols.error}.`);
      } else {
        columns = parsedCols.value.map(c => c.trim()).filter(Boolean).slice(0, MAX_COLUMNS);
      }
    }

    // Reject unknown keys to avoid silent typos.
    const allowedKeys = new Set(["id", "title", "kind", "source", "refreshSeconds", "refresh_seconds", "columns", "project"]);
    for (const [k, entry] of section.fields.entries()) {
      if (!allowedKeys.has(k)) {
        sectionErrors.push(`Line ${entry.line}: unknown panel key "${k}".`);
      }
    }

    if (sectionErrors.length > 0) {
      errors.push(...sectionErrors);
      continue;
    }

    if (id !== undefined && title !== undefined && kind !== undefined && source !== undefined) {
      seenIds.add(id);
      panels.push({
        id,
        title: title.trim(),
        kind,
        source: source.trim(),
        refreshSeconds,
        ...(columns !== undefined && columns.length > 0 ? { columns } : {}),
        ...(project !== undefined && project.trim() !== "" ? { project: project.trim() } : {}),
      });
    }
  }

  return { panels, errors };
}

/** Serialize PanelDefinition[] into clean TOML. */
export function serializePanelsToml(panels: readonly PanelDefinition[]): string {
  const out: string[] = [
    "# Toolroll declarative read-only TUI panels (~/.toolroll/panels.toml)",
    "# Strictly read-only: json-file, status-url, or command-snapshot (pre-written JSON).",
    "",
  ];
  for (const panel of panels) {
    out.push("[[panel]]");
    out.push(`id = ${escapeTomlString(panel.id)}`);
    out.push(`title = ${escapeTomlString(panel.title)}`);
    out.push(`kind = ${escapeTomlString(panel.kind)}`);
    out.push(`source = ${escapeTomlString(panel.source)}`);
    out.push(`refreshSeconds = ${clampRefreshSeconds(panel.refreshSeconds)}`);
    if (panel.columns !== undefined && panel.columns.length > 0) {
      out.push(`columns = [${panel.columns.map(escapeTomlString).join(", ")}]`);
    }
    if (panel.project !== undefined && panel.project.trim() !== "") {
      out.push(`project = ${escapeTomlString(panel.project.trim())}`);
    }
    out.push("");
  }
  return `${out.join("\n").trimEnd()}\n`;
}

/** Load parsed PanelDefinition entries from panels.toml (returns empty list when file is absent). */
export function loadPanelDefinitions(options?: { file?: string; env?: NodeJS.ProcessEnv; home?: string }): {
  file: string;
  panels: PanelDefinition[];
  errors: string[];
} {
  const file = panelsFilePath(options);
  let st;
  try {
    st = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file, panels: [], errors: [] };
    }
    return { file, panels: [], errors: [`Could not inspect panels file: ${(error as NodeJS.ErrnoException).code ?? "error"}`] };
  }
  if (!st.isFile()) {
    return { file, panels: [], errors: ["panels.toml must be a regular file (not a symlink or directory)."] };
  }
  if (st.size > MAX_PANEL_BYTES) {
    return { file, panels: [], errors: [`panels.toml exceeds ${MAX_PANEL_BYTES} bytes.`] };
  }
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    return { file, panels: [], errors: ["Could not read panels.toml."] };
  }
  const parsed = parsePanelsToml(content);
  return { file, ...parsed };
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.panels-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    renameSync(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/** Validate a single PanelDefinition before saving. */
function validatePanelDefinition(panel: PanelDefinition): string | null {
  if (!PANEL_ID_PATTERN.test(panel.id)) return `Panel id "${panel.id}" must match [a-z0-9_-]{1,48}.`;
  if (panel.title.trim() === "") return "Panel title must not be empty.";
  if (!(PANEL_KINDS as readonly string[]).includes(panel.kind)) {
    return `Panel kind must be one of ${PANEL_KINDS.join(", ")}.`;
  }
  if (panel.source.trim() === "") return "Panel source must not be empty.";
  if (panel.kind === "status-url") {
    const checked = validateStatusUrl(panel.source.trim());
    if (!checked.ok) return checked.error;
  } else if (isSecretPath(panel.source.trim())) {
    return "Refused secret or sensitive file path.";
  }
  return null;
}

/** Register or update a panel in panels.toml atomically. */
export function upsertPanelDefinition(
  panel: PanelDefinition,
  options?: { file?: string; env?: NodeJS.ProcessEnv; home?: string },
): { ok: true; file: string; panel: PanelDefinition; created: boolean } | { ok: false; error: string } {
  const normalized: PanelDefinition = {
    id: panel.id.trim(),
    title: panel.title.trim(),
    kind: panel.kind,
    source: panel.source.trim(),
    refreshSeconds: clampRefreshSeconds(panel.refreshSeconds),
    ...(panel.columns !== undefined && panel.columns.length > 0
      ? { columns: panel.columns.map(c => c.trim()).filter(Boolean).slice(0, MAX_COLUMNS) }
      : {}),
    ...(panel.project !== undefined && panel.project.trim() !== "" ? { project: panel.project.trim() } : {}),
  };
  const err = validatePanelDefinition(normalized);
  if (err !== null) return { ok: false, error: err };

  const loaded = loadPanelDefinitions(options);
  // Writing back only the panels that were read would erase the rest.
  if (loaded.errors.length > 0) return { ok: false, error: `Nothing was saved: panels.toml has a problem to fix first. ${loaded.errors[0]}` };
  const existingIdx = loaded.panels.findIndex(p => p.id === normalized.id);
  if (existingIdx === -1 && loaded.panels.length >= MAX_PANELS) {
    return { ok: false, error: `Maximum of ${MAX_PANELS} panels reached.` };
  }
  const next = [...loaded.panels];
  const created = existingIdx === -1;
  if (created) next.push(normalized);
  else next[existingIdx] = normalized;
  writeFileAtomically(loaded.file, serializePanelsToml(next));
  return { ok: true, file: loaded.file, panel: normalized, created };
}

/** Remove a panel by id from panels.toml atomically. */
export function removePanelDefinition(
  id: string,
  options?: { file?: string; env?: NodeJS.ProcessEnv; home?: string },
): { ok: true; file: string; id: string; removed: boolean } | { ok: false; error: string } {
  if (!PANEL_ID_PATTERN.test(id)) {
    return { ok: false, error: `Panel id "${id}" must match [a-z0-9_-]{1,48}.` };
  }
  const loaded = loadPanelDefinitions(options);
  if (loaded.errors.length > 0) return { ok: false, error: `Nothing was saved: panels.toml has a problem to fix first. ${loaded.errors[0]}` };
  const next = loaded.panels.filter(p => p.id !== id);
  if (next.length === loaded.panels.length) {
    return { ok: true, file: loaded.file, id, removed: false };
  }
  writeFileAtomically(loaded.file, serializePanelsToml(next));
  return { ok: true, file: loaded.file, id, removed: true };
}

// ---- Bounded, safe source reading -------------------------------------------------------------------------------

function safeRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const cleanRoot = root.endsWith(sep) ? root.slice(0, -1) : root;
  return target === cleanRoot || target.startsWith(`${cleanRoot}${sep}`);
}

function buildAllowedRoots(options?: PanelsReadOptions): string[] {
  const env = options?.env ?? process.env;
  const home = options?.home ?? env["HOME"] ?? homedir();
  const candidates = [home, ...(options?.repos ?? []), ...(options?.allowedRoots ?? [])];
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    if (typeof item !== "string" || item.trim() === "") continue;
    const real = safeRealpath(item.trim());
    if (real !== null && !seen.has(real)) {
      seen.add(real);
      roots.push(real);
    }
  }
  return roots;
}

function expandUserPath(source: string, home: string): string {
  if (source === "~") return home;
  if (source.startsWith("~/")) return join(home, source.slice(2));
  return isAbsolute(source) ? resolve(source) : resolve(source);
}

function readBoundedUtf8(filePath: string): { ok: true; text: string; mtimeIso: string } | { ok: false; error: string } {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { ok: false, error: "Panel source must be a regular file." };
    if (st.size > MAX_PANEL_BYTES) {
      return { ok: false, error: `Panel file exceeds maximum size of ${MAX_PANEL_BYTES} bytes.` };
    }
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(MAX_PANEL_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > MAX_PANEL_BYTES) {
      return { ok: false, error: `Panel file exceeds maximum size of ${MAX_PANEL_BYTES} bytes.` };
    }
    const slice = buf.subarray(0, total);
    if (slice.includes(0)) {
      return { ok: false, error: "Panel file contains binary NUL bytes." };
    }
    return { ok: true, text: slice.toString("utf8"), mtimeIso: st.mtime.toISOString() };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, error: code === "ENOENT" ? "Panel file not found." : `Could not read panel file (${code ?? "error"}).` };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** Securely read a local JSON file for json-file or command-snapshot panels. */
export function readBoundedJsonFile(
  source: string,
  options?: PanelsReadOptions,
): { ok: true; data: unknown; mtimeIso: string; resolvedPath: string } | { ok: false; error: string } {
  const env = options?.env ?? process.env;
  const home = options?.home ?? env["HOME"] ?? homedir();
  const expanded = expandUserPath(source.trim(), home);

  if (isSecretPath(source.trim()) || isSecretPath(expanded)) {
    return { ok: false, error: "Refused secret or sensitive file path." };
  }

  let lstat;
  try {
    lstat = lstatSync(expanded);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ok: false, error: code === "ENOENT" ? "Panel file not found." : `Panel file cannot be inspected (${code ?? "error"}).` };
  }

  const real = safeRealpath(expanded);
  if (real === null) {
    return { ok: false, error: "Panel file could not be resolved." };
  }

  if (isSecretPath(real)) {
    return { ok: false, error: "Refused secret or sensitive file path." };
  }

  const allowedRoots = buildAllowedRoots(options);
  const insideAllowed = allowedRoots.some(root => isWithinRoot(real, root));
  if (!insideAllowed) {
    if (lstat.isSymbolicLink()) {
      return { ok: false, error: "Refused symlink escaping allowed home or repository directories." };
    }
    // Check if an ancestor symlink caused the escape (e.g. a symlinked dir inside home).
    const rawInsideAllowed = allowedRoots.some(root => isWithinRoot(expanded, root));
    if (rawInsideAllowed) {
      return { ok: false, error: "Refused symlink escaping allowed home or repository directories." };
    }
    return { ok: false, error: "Refused panel file outside allowed home or repository directories." };
  }

  const read = readBoundedUtf8(real);
  if (!read.ok) return read;

  try {
    const data: unknown = JSON.parse(read.text);
    return { ok: true, data, mtimeIso: read.mtimeIso, resolvedPath: real };
  } catch {
    return { ok: false, error: "Panel file is not valid JSON." };
  }
}

async function readBoundedStatusUrl(
  source: string,
  options?: PanelsReadOptions,
): Promise<{ ok: true; data: unknown; updatedAt: string } | { ok: false; error: string }> {
  const checked = validateStatusUrl(source.trim());
  if (!checked.ok) return checked;
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  try {
    const res = await fetchImpl(checked.url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { ok: false, error: `Status URL returned HTTP ${res.status}.` };
    }
    const contentLength = res.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_PANEL_BYTES) {
      return { ok: false, error: `Status URL response exceeds ${MAX_PANEL_BYTES} bytes.` };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (res.body !== null && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined) {
            total += value.byteLength;
            if (total > MAX_PANEL_BYTES) {
              await reader.cancel().catch(() => {});
              return { ok: false, error: `Status URL response exceeds ${MAX_PANEL_BYTES} bytes.` };
            }
            chunks.push(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_PANEL_BYTES) {
        return { ok: false, error: `Status URL response exceeds ${MAX_PANEL_BYTES} bytes.` };
      }
      chunks.push(Buffer.from(text, "utf8"));
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const data: unknown = JSON.parse(body);
    const updatedAt = (options?.now ?? new Date()).toISOString();
    return { ok: true, data, updatedAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch status URL.";
    return { ok: false, error: scrubPanelText(message) || "Failed to fetch status URL." };
  }
}

// ---- Normalization: arbitrary JSON -> PanelCard[] ---------------------------------------------------------------

function formatScalarValue(value: unknown, keyHint?: string): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return scrubPanelText(value, keyHint) || "—";
  if (typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    return keyHint !== undefined && isSensitiveKey(keyHint) ? REDACTED : text;
  }
  if (Array.isArray(value)) {
    const joined = value
      .slice(0, 8)
      .map(item => (item !== null && typeof item === "object" ? JSON.stringify(item) : String(item)))
      .join(", ");
    const suffix = value.length > 8 ? ` (+${value.length - 8})` : "";
    return scrubPanelText(`${joined}${suffix}`, keyHint) || "—";
  }
  if (typeof value === "object") {
    try {
      const entries = Object.entries(value as Record<string, unknown>).slice(0, 4);
      const compact = entries.map(([k, v]) => `${k}=${isSensitiveKey(k) ? REDACTED : String(v)}`).join(" ");
      return scrubPanelText(compact, keyHint) || "—";
    } catch {
      return "—";
    }
  }
  return "—";
}

function validUpdatedAt(candidate: unknown, fallback: string): string {
  if (typeof candidate === "string" && candidate.trim() !== "") {
    const d = new Date(candidate.trim());
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return fallback;
}

function isRowEntry(value: unknown): value is { label: unknown; value: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value) && "label" in value && "value" in value;
}

function normalizeObjectToCard(
  obj: Record<string, unknown>,
  defaults: { id: string; title: string; columns?: readonly string[]; updatedAt: string },
): PanelCard {
  const rawId = typeof obj["id"] === "string" && PANEL_ID_PATTERN.test(obj["id"].trim()) ? obj["id"].trim() : defaults.id;
  const titleCandidate =
    typeof obj["title"] === "string" && obj["title"].trim() !== ""
      ? obj["title"]
      : typeof obj["name"] === "string" && obj["name"].trim() !== ""
        ? obj["name"]
        : defaults.title;
  const title = scrubPanelText(titleCandidate) || defaults.title;

  const subtitleCandidate =
    typeof obj["subtitle"] === "string" && obj["subtitle"].trim() !== ""
      ? obj["subtitle"]
      : typeof obj["summary"] === "string" && obj["summary"].trim() !== ""
        ? obj["summary"]
        : typeof obj["description"] === "string" && obj["description"].trim() !== ""
          ? obj["description"]
          : undefined;
  const subtitle = subtitleCandidate !== undefined ? scrubPanelText(subtitleCandidate) : undefined;

  const toneInput =
    obj["tone"] !== undefined
      ? obj["tone"]
      : obj["status"] !== undefined
        ? obj["status"]
        : obj["state"] !== undefined
          ? obj["state"]
          : obj["healthy"] !== undefined
            ? obj["healthy"]
            : obj["ok"];
  const tone = normalizePanelTone(toneInput);
  const updatedAt = validUpdatedAt(obj["updatedAt"] ?? obj["updated_at"] ?? obj["timestamp"], defaults.updatedAt);

  const rows: PanelRow[] = [];
  if (Array.isArray(obj["rows"]) && obj["rows"].every(isRowEntry)) {
    for (const entry of obj["rows"].slice(0, MAX_ROWS_PER_CARD)) {
      const label = scrubPanelText(String(entry.label ?? ""));
      if (label === "") continue;
      if (defaults.columns !== undefined && defaults.columns.length > 0 && !defaults.columns.includes(label)) {
        continue;
      }
      rows.push({ label, value: formatScalarValue(entry.value, label) });
    }
  } else {
    const metadataKeys = new Set(["id", "title", "name", "subtitle", "summary", "description", "tone", "updatedAt", "updated_at", "timestamp"]);
    const keys =
      defaults.columns !== undefined && defaults.columns.length > 0
        ? defaults.columns.filter(col => Object.prototype.hasOwnProperty.call(obj, col))
        : Object.keys(obj).filter(k => !metadataKeys.has(k));

    for (const key of keys.slice(0, MAX_ROWS_PER_CARD)) {
      const label = scrubPanelText(key);
      if (label === "") continue;
      rows.push({ label, value: formatScalarValue(obj[key], key) });
    }
    // If all keys were metadata keys (e.g. only title + status), keep status/state as a row.
    if (rows.length === 0) {
      for (const fallbackKey of ["status", "state", "ok", "healthy"] as const) {
        if (Object.prototype.hasOwnProperty.call(obj, fallbackKey)) {
          rows.push({ label: fallbackKey, value: formatScalarValue(obj[fallbackKey], fallbackKey) });
        }
      }
    }
  }

  return {
    id: rawId,
    title,
    ...(subtitle !== undefined && subtitle !== "" ? { subtitle } : {}),
    tone,
    rows,
    updatedAt,
  };
}

/** Convert any parsed JSON object/array/primitive into normalized PanelCard[]. */
export function normalizeJsonToPanelCards(
  data: unknown,
  panel: Pick<PanelDefinition, "id" | "title" | "columns">,
  fallbackUpdatedAt: string,
): PanelCard[] {
  if (Array.isArray(data)) {
    if (data.length === 0) {
      return [{ id: panel.id, title: scrubPanelText(panel.title) || panel.id, tone: "neutral", rows: [{ label: "items", value: "0" }], updatedAt: fallbackUpdatedAt }];
    }
    const allObjects = data.every(item => item !== null && typeof item === "object" && !Array.isArray(item));
    if (allObjects) {
      return (data as Record<string, unknown>[]).slice(0, MAX_CARDS_PER_PANEL).map((item, idx) =>
        normalizeObjectToCard(item, {
          id: `${panel.id}-${idx + 1}`.slice(0, 48),
          title: `${panel.title} #${idx + 1}`,
          ...(panel.columns !== undefined ? { columns: panel.columns } : {}),
          updatedAt: fallbackUpdatedAt,
        }),
      );
    }
    const rows: PanelRow[] = data.slice(0, MAX_ROWS_PER_CARD).map((item, idx) => ({
      label: `#${idx + 1}`,
      value: formatScalarValue(item),
    }));
    return [{ id: panel.id, title: scrubPanelText(panel.title) || panel.id, tone: "neutral", rows, updatedAt: fallbackUpdatedAt }];
  }

  if (data !== null && typeof data === "object") {
    const record = data as Record<string, unknown>;
    const envelopeUpdatedAt = validUpdatedAt(record["updatedAt"] ?? record["updated_at"] ?? record["timestamp"], fallbackUpdatedAt);
    const listField = Array.isArray(record["cards"])
      ? record["cards"]
      : Array.isArray(record["items"])
        ? record["items"]
        : undefined;
    if (listField !== undefined && listField.every(item => item !== null && typeof item === "object" && !Array.isArray(item))) {
      if (listField.length === 0) {
        return [{ id: panel.id, title: scrubPanelText(panel.title) || panel.id, tone: "neutral", rows: [{ label: "items", value: "0" }], updatedAt: envelopeUpdatedAt }];
      }
      return (listField as Record<string, unknown>[]).slice(0, MAX_CARDS_PER_PANEL).map((item, idx) =>
        normalizeObjectToCard(item, {
          id: `${panel.id}-${idx + 1}`.slice(0, 48),
          title: `${panel.title} #${idx + 1}`,
          ...(panel.columns !== undefined ? { columns: panel.columns } : {}),
          updatedAt: envelopeUpdatedAt,
        }),
      );
    }
    return [
      normalizeObjectToCard(record, {
        id: panel.id,
        title: panel.title,
        ...(panel.columns !== undefined ? { columns: panel.columns } : {}),
        updatedAt: envelopeUpdatedAt,
      }),
    ];
  }

  return [
    {
      id: panel.id,
      title: scrubPanelText(panel.title) || panel.id,
      tone: normalizePanelTone(data),
      rows: [{ label: "value", value: formatScalarValue(data) }],
      updatedAt: fallbackUpdatedAt,
    },
  ];
}

/** Read and normalize a single PanelDefinition into a PanelSnapshot (never executes commands). */
export async function readPanelSnapshot(panel: PanelDefinition, options?: PanelsReadOptions): Promise<PanelSnapshot> {
  const nowIso = (options?.now ?? new Date()).toISOString();
  const base = {
    id: panel.id,
    title: scrubPanelText(panel.title) || panel.id,
    kind: panel.kind,
    source: scrubPanelText(panel.source),
    refreshSeconds: clampRefreshSeconds(panel.refreshSeconds),
    ...(panel.columns !== undefined ? { columns: panel.columns } : {}),
    ...(panel.project !== undefined ? { project: panel.project } : {}),
  };

  if (panel.kind === "status-url") {
    const res = await readBoundedStatusUrl(panel.source, options);
    if (!res.ok) {
      return { ...base, ok: false, cards: [], error: res.error, updatedAt: nowIso };
    }
    const cards = normalizeJsonToPanelCards(res.data, panel, res.updatedAt);
    return { ...base, ok: true, cards, updatedAt: res.updatedAt };
  }

  // Both "json-file" and "command-snapshot" read pre-written JSON files — ZERO shell execution!
  const fileRes = readBoundedJsonFile(panel.source, options);
  if (!fileRes.ok) {
    return { ...base, ok: false, cards: [], error: fileRes.error, updatedAt: nowIso };
  }
  const cards = normalizeJsonToPanelCards(fileRes.data, panel, fileRes.mtimeIso);
  return { ...base, ok: true, cards, updatedAt: fileRes.mtimeIso };
}

/** Load panels.toml and evaluate every matching panel into PanelSnapshot[]. */
export async function readAllPanels(options?: PanelsReadOptions): Promise<{
  file: string;
  panels: PanelSnapshot[];
  cards: PanelCard[];
  errors: string[];
  updatedAt: string;
}> {
  const nowIso = (options?.now ?? new Date()).toISOString();
  const loaded = loadPanelDefinitions(options);
  const filtered = loaded.panels.filter(panel => {
    if (options?.id !== undefined && options.id.trim() !== "" && panel.id !== options.id.trim()) return false;
    if (options?.visibleProjects !== undefined && options.visibleProjects !== null && panel.project !== undefined) {
      if (!options.visibleProjects.includes(panel.project)) return false;
    }
    if (options?.project !== undefined && options.project.trim() !== "" && panel.project !== undefined) {
      if (panel.project !== options.project.trim()) return false;
    }
    return true;
  });

  const snapshots = await Promise.all(filtered.map(panel => readPanelSnapshot(panel, options)));
  const cards = snapshots.flatMap(s => s.cards);
  return {
    file: loaded.file,
    panels: snapshots,
    cards,
    errors: loaded.errors,
    updatedAt: nowIso,
  };
}

// ---- CLI helpers for `toolroll card` declarative panel operations -----------------------------------------------

export const CARD_PANEL_VALUE_FLAGS: ReadonlySet<string> = new Set(["remove"]);

/** Determine whether a `toolroll card ...` invocation targets declarative panels rather than built-in chat card sources. */
export function isPanelCardCliInvocation(
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  builtInSources: readonly string[],
): boolean {
  if (flags.has("list") || flags.has("remove")) return true;
  const first = positional[0];
  if (first === undefined) return false;
  if (first === "list" || first === "remove") return true;
  if (builtInSources.includes(first)) return false;
  if (first.startsWith("http://") || first.startsWith("https://")) return true;
  if (first.endsWith(".json") || first.includes("/") || first.includes("\\") || first.startsWith(".") || first.startsWith("~")) {
    return true;
  }
  return existsSync(first);
}

/** Human-readable preview lines for a set of PanelCards. */
function formatPanelCardsPlain(cards: readonly PanelCard[]): string[] {
  const lines: string[] = [];
  for (const card of cards) {
    const header = `${card.title} [${card.tone}]${card.subtitle !== undefined ? ` — ${card.subtitle}` : ""}`;
    lines.push(header);
    for (const row of card.rows) {
      lines.push(`  ${row.label}: ${row.value}`);
    }
  }
  return lines;
}

export type PanelCardCliContext = {
  json: boolean;
  now: Date;
  env?: NodeJS.ProcessEnv;
  home?: string;
  repos?: readonly string[];
  allowedRoots?: readonly string[];
  fetch?: typeof globalThis.fetch;
  ok: (result: Record<string, unknown>, lines: () => string[]) => number;
  no: (reason: string, message: string) => number;
};

/** Execute declarative panel operations for `toolroll card`: list, remove, or register/preview a JSON/URL source. */
export async function runPanelCardCommand(
  positional: readonly string[],
  flags: ReadonlyMap<string, string | true>,
  context: PanelCardCliContext,
): Promise<number> {
  const strFlag = (name: string): string | undefined => {
    const v = flags.get(name);
    return typeof v === "string" ? v : undefined;
  };
  const readOpts: PanelsReadOptions = {
    now: context.now,
    ...(context.env !== undefined ? { env: context.env } : {}),
    ...(context.home !== undefined ? { home: context.home } : {}),
    ...(context.repos !== undefined ? { repos: context.repos } : {}),
    ...(context.allowedRoots !== undefined ? { allowedRoots: context.allowedRoots } : {}),
    ...(context.fetch !== undefined ? { fetch: context.fetch } : {}),
  };

  // 1. List registered panels: `toolroll card list` or `toolroll card --list`
  if (flags.has("list") || positional[0] === "list") {
    const result = await readAllPanels(readOpts);
    return context.ok(
      {
        action: "list",
        file: result.file,
        panels: result.panels,
        cards: result.cards,
        ...(result.errors.length > 0 ? { errors: result.errors } : {}),
      },
      () => {
        if (result.panels.length === 0) {
          return [`No declarative panels registered in ${result.file}.`, "Add one with: toolroll card <path.json> [--id <slug>] [--title \"<title>\"]"];
        }
        const lines: string[] = [`Panels (${result.panels.length}) from ${result.file}:`];
        for (const panel of result.panels) {
          lines.push(`- ${panel.id} (${panel.kind}, ${panel.refreshSeconds}s): ${panel.title}`);
          if (!panel.ok) {
            lines.push(`  error: ${panel.error ?? "unavailable"}`);
          } else {
            for (const preview of formatPanelCardsPlain(panel.cards)) {
              lines.push(`  ${preview}`);
            }
          }
        }
        return lines;
      },
    );
  }

  // 2. Remove a panel: `toolroll card remove <id>` or `toolroll card --remove <id>`
  const removeFlag = strFlag("remove");
  if (removeFlag !== undefined || positional[0] === "remove") {
    const id = removeFlag ?? positional[1];
    if (id === undefined || id.trim() === "") {
      return context.no("usage", "Use: toolroll card remove <id> (or --remove <id>).");
    }
    const removed = removePanelDefinition(id.trim(), readOpts);
    if (!removed.ok) return context.no("usage", removed.error);
    if (!removed.removed) {
      return context.no("not-found", `No panel with id "${removed.id}" in ${removed.file}.`);
    }
    return context.ok(
      { action: "remove", id: removed.id, removed: true, file: removed.file },
      () => [`Removed panel "${removed.id}" from ${removed.file}.`],
    );
  }

  // 3. Register/preview a panel source: `toolroll card <path.json|url> [--id <slug>] [--title "<title>"]`
  const rawSource = positional[0];
  if (rawSource === undefined || rawSource.trim() === "") {
    return context.no("usage", "Use: toolroll card <source|path.json|list|remove <id>> [--id <slug>] [--title \"<title>\"] [--list] [--remove <id>] [--json].");
  }

  const isUrl = rawSource.startsWith("http://") || rawSource.startsWith("https://");
  const kindFlag = strFlag("kind");
  let kind: PanelKind;
  if (kindFlag !== undefined) {
    if (!(PANEL_KINDS as readonly string[]).includes(kindFlag)) {
      return context.no("usage", `Unsupported --kind "${kindFlag}". Use one of: ${PANEL_KINDS.join(", ")}.`);
    }
    kind = kindFlag as PanelKind;
  } else {
    kind = isUrl ? "status-url" : "json-file";
  }

  const env = context.env ?? process.env;
  const home = context.home ?? env["HOME"] ?? homedir();
  const normalizedSource = isUrl ? rawSource.trim() : expandUserPath(rawSource.trim(), home);

  const defaultStem = isUrl
    ? (() => {
        try {
          const u = new URL(normalizedSource);
          return `${u.hostname}-${u.pathname.split("/").filter(Boolean).pop() ?? "status"}`;
        } catch {
          return "status";
        }
      })()
    : basename(normalizedSource, extname(normalizedSource));
  const id = strFlag("id")?.trim() ?? slugifyPanelId(defaultStem);
  if (!PANEL_ID_PATTERN.test(id)) {
    return context.no("usage", `Panel id "${id}" must match [a-z0-9_-]{1,48}.`);
  }

  const explicitTitle = strFlag("title")?.trim();
  const defaultTitle =
    explicitTitle !== undefined && explicitTitle !== ""
      ? explicitTitle
      : defaultStem
          .replace(/[-_]+/g, " ")
          .replace(/\b\w/g, ch => ch.toUpperCase())
          .trim() || id;
  const project = strFlag("repo")?.trim();

  const candidate: PanelDefinition = {
    id,
    title: defaultTitle,
    kind,
    source: normalizedSource,
    refreshSeconds: DEFAULT_REFRESH_SECONDS,
    ...(project !== undefined && project !== "" ? { project: resolve(project) } : {}),
  };

  // Validate and preview BEFORE saving to panels.toml.
  const preview = await readPanelSnapshot(candidate, readOpts);
  if (!preview.ok) {
    return context.no("refused", preview.error ?? "Could not read panel source.");
  }

  // If no explicit --title was passed and the single card carried its own title, adopt it.
  const finalTitle =
    explicitTitle !== undefined && explicitTitle !== ""
      ? explicitTitle
      : preview.cards.length === 1 && preview.cards[0]!.title !== ""
        ? preview.cards[0]!.title
        : defaultTitle;

  const saved = upsertPanelDefinition({ ...candidate, title: finalTitle }, readOpts);
  if (!saved.ok) {
    return context.no("refused", saved.error);
  }

  return context.ok(
    {
      action: saved.created ? "registered" : "updated",
      file: saved.file,
      panel: saved.panel,
      cards: preview.cards,
    },
    () => [
      `${saved.created ? "Registered" : "Updated"} panel "${saved.panel.id}" in ${saved.file}.`,
      ...formatPanelCardsPlain(preview.cards),
    ],
  );
}
