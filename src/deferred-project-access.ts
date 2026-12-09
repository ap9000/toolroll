/**
 * Persistent folder-access blocks for saved deferred projects (e.g. macOS TCC on ~/Documents).
 *
 * When a saved project's folder refuses access (EPERM/EACCES or git "Operation not permitted"),
 * the worker backs off to 30 minutes instead of probing every few minutes, records the block once in
 * `installation_fact`, and surfaces it once as a needs-you attention item on the project. Clicking
 * "Try again" stamps `retryRequestedAt` so the worker re-checks immediately on its next beat; connecting
 * or removing the project clears the record.
 */
import { projectName } from "./project.js";
import { shortPathOf } from "./settings-data.js";
import type { Store } from "./store.js";

/** Backoff between automatic probes when a saved project fails with a permission/privacy refusal (30 min). */
export const DEFERRED_PERMISSION_RETRY_MS = 30 * 60_000;

export const DEFERRED_ACCESS_FACT_PREFIX = "deferred-project-blocked:";
const PERMISSION_CODES = new Set(["EPERM", "EACCES"]);
const PERMISSION_TEXT = /operation not permitted|permission denied|\bEPERM\b|\bEACCES\b/i;

export type DeferredProjectBlock = {
  path: string;
  kind: "permission";
  message: string;
  detail: string;
  blockedAt: string;
  notifiedAt: string;
  retryRequestedAt: string | null;
  retryHandledAt: string | null;
};

const factKey = (path: string): string => `${DEFERRED_ACCESS_FACT_PREFIX}${path}`;

/** Whether an error object, errno code, or command stderr indicates an OS permission / macOS privacy refusal. */
export function isPermissionRefusal(errorOrText: unknown): boolean {
  if (typeof errorOrText === "string") return PERMISSION_TEXT.test(errorOrText);
  if (errorOrText !== null && typeof errorOrText === "object") {
    const code = (errorOrText as { code?: unknown }).code;
    if (typeof code === "string" && PERMISSION_CODES.has(code)) return true;
    const message = (errorOrText as { message?: unknown }).message;
    if (typeof message === "string" && PERMISSION_TEXT.test(message)) return true;
  }
  return false;
}

/** Plain-English guidance shown once when the service is blocked from reading a saved project folder. */
export function deferredAccessMessage(folder: string, platform: NodeJS.Platform = process.platform): string {
  const shown = shortPathOf(folder);
  if (platform === "darwin") {
    return `Toolroll can't read ${shown} — macOS blocks it. Grant the service access to that folder in System Settings → Privacy & Security → Files and Folders/Full Disk Access, or remove the project.`;
  }
  return `Toolroll can't read ${shown} — access is denied. Grant the service permission to read that folder, or remove the project.`;
}

function parseBlock(key: string, value: string): DeferredProjectBlock | null {
  if (!key.startsWith(DEFERRED_ACCESS_FACT_PREFIX)) return null;
  const path = key.slice(DEFERRED_ACCESS_FACT_PREFIX.length);
  if (path === "") return null;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (parsed === null || typeof parsed !== "object" || parsed["kind"] !== "permission") return null;
    const message = typeof parsed["message"] === "string" ? parsed["message"] : deferredAccessMessage(path);
    const detail = typeof parsed["detail"] === "string" ? parsed["detail"] : "";
    const blockedAt = typeof parsed["blockedAt"] === "string" ? parsed["blockedAt"] : "";
    const notifiedAt = typeof parsed["notifiedAt"] === "string" ? parsed["notifiedAt"] : blockedAt;
    const retryRequestedAt = typeof parsed["retryRequestedAt"] === "string" ? parsed["retryRequestedAt"] : null;
    const retryHandledAt = typeof parsed["retryHandledAt"] === "string" ? parsed["retryHandledAt"] : null;
    return { path, kind: "permission", message, detail, blockedAt, notifiedAt, retryRequestedAt, retryHandledAt };
  } catch {
    return null;
  }
}

/** Read the persisted permission block for one saved project path, or null when unblocked. */
export function getDeferredProjectBlock(store: Store, path: string): DeferredProjectBlock | null {
  const raw = store.installationFact(factKey(path));
  return raw === null ? null : parseBlock(factKey(path), raw);
}

/** Every saved project currently blocked by an OS permission/privacy refusal, newest first. */
export function listDeferredProjectBlocks(store: Store): DeferredProjectBlock[] {
  const rows = store.handle
    .prepare("SELECT key, value FROM installation_fact WHERE key >= ? AND key < ? ORDER BY created_at DESC, key ASC")
    .all(DEFERRED_ACCESS_FACT_PREFIX, "deferred-project-blocked;");
  const out: DeferredProjectBlock[] = [];
  for (const row of rows) {
    const parsed = parseBlock(String(row["key"]), String(row["value"]));
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

/** Whether a person's Try again request is waiting for the worker's next probe. */
export function isDeferredRetryPending(block: DeferredProjectBlock): boolean {
  return block.retryRequestedAt !== null && (block.retryHandledAt === null || block.retryRequestedAt > block.retryHandledAt);
}

/**
 * Record a persistent permission refusal for `path` and surface it ONCE (durable needs-you record + single attention
 * notification). Repeated refusals keep the original record without sending duplicate notifications.
 */
export function recordDeferredProjectBlocked(
  store: Store,
  input: { path: string; detail: string; now: Date; platform?: NodeJS.Platform },
): { surfaced: boolean; message: string } {
  const key = factKey(input.path);
  const message = deferredAccessMessage(input.path, input.platform);
  const at = input.now.toISOString();
  return store.transact(() => {
    const existingRaw = store.installationFact(key);
    const existing = existingRaw === null ? null : parseBlock(key, existingRaw);
    if (existing !== null) {
      const updated: DeferredProjectBlock = { ...existing, detail: input.detail.slice(0, 500) };
      store.handle.prepare("UPDATE installation_fact SET value = ? WHERE key = ?").run(JSON.stringify(updated), key);
      return { surfaced: false, message: existing.message };
    }
    const block: DeferredProjectBlock = {
      path: input.path,
      kind: "permission",
      message,
      detail: input.detail.slice(0, 500),
      blockedAt: at,
      notifiedAt: at,
      retryRequestedAt: null,
      retryHandledAt: null,
    };
    store.handle
      .prepare("INSERT OR REPLACE INTO installation_fact (key, value, created_at) VALUES (?, ?, ?)")
      .run(key, JSON.stringify(block), at);
    store.enqueueNotification(
      {
        dedupeKey: `project-unreadable:${input.path}:${at}`,
        kind: "project-unreadable",
        source: { project: input.path },
        pushClass: "attention",
        link: "/projects",
        subject: `${projectName(input.path)} needs folder access`,
        body: message,
      },
      input.now,
    );
    store.bumpWake();
    return { surfaced: true, message };
  });
}

/** Clear a project's persisted permission block (once it connects or is removed). Returns whether one was cleared. */
export function clearDeferredProjectBlocked(store: Store, path: string): boolean {
  return store.transact(() => {
    const changed = Number(store.handle.prepare("DELETE FROM installation_fact WHERE key = ?").run(factKey(path)).changes) > 0;
    if (changed) store.bumpWake();
    return changed;
  });
}

/** A person tapped "Try again" on a blocked project: ask the worker to re-probe immediately. */
export function requestDeferredProjectRetry(store: Store, path: string, now: Date): boolean {
  const key = factKey(path);
  return store.transact(() => {
    const raw = store.installationFact(key);
    const block = raw === null ? null : parseBlock(key, raw);
    if (block === null) return false;
    const updated: DeferredProjectBlock = { ...block, retryRequestedAt: now.toISOString() };
    store.handle.prepare("UPDATE installation_fact SET value = ? WHERE key = ?").run(JSON.stringify(updated), key);
    store.bumpWake();
    return true;
  });
}

/** Called by the worker: returns true once when a person asked to re-check `path` right now. */
export function consumeDeferredProjectRetry(store: Store, path: string): boolean {
  const key = factKey(path);
  const pre = store.installationFact(key);
  const preBlock = pre === null ? null : parseBlock(key, pre);
  if (preBlock === null || !isDeferredRetryPending(preBlock)) return false;
  return store.transact(() => {
    const raw = store.installationFact(key);
    const block = raw === null ? null : parseBlock(key, raw);
    if (block === null || !isDeferredRetryPending(block)) return false;
    const updated: DeferredProjectBlock = { ...block, retryHandledAt: block.retryRequestedAt };
    store.handle.prepare("UPDATE installation_fact SET value = ? WHERE key = ?").run(JSON.stringify(updated), key);
    return true;
  });
}
