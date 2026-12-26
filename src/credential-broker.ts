/**
 * Host-side 1Password Credential Broker (ADR 0007).
 *
 * Strictly enforces zero secret exposure to LLMs or remote clients:
 * - Listing returns opaque login metadata only (`id`, `title`, `vault`, `domains`, `hasOtp`).
 * - Secret reads (`username`, `password`, `otp`) require a host-verified browser origin that strictly matches
 *   one of the item's recorded domains (blocking prompt-injection phishing to untrusted origins).
 * - Secrets are returned ONLY to the in-process CDP injector (`browser-control.ts`) and never serialized over RPC.
 */

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { parse } from "tldts";
import { withoutLeadTokenEnv } from "./names.js";
import { personPath, sound, whyNotRun } from "./program-folders.js";

export type CredentialField = "username" | "password" | "otp";

export interface CredentialSummary {
  id: string;
  title: string;
  vault: string;
  domains: string[];
  hasOtp: boolean;
}

export interface CredentialBrokerDeps {
  opPath?: () => string | null;
  execOp?: (args: readonly string[], timeoutMs: number) => Promise<string>;
  nowMs?: () => number;
}

const OP_TIMEOUT_MS = 15_000;
const LIST_CACHE_TTL_MS = 15_000;
const ITEM_ID = /^[A-Za-z0-9_-]{8,64}$/;

function findOpCli(): string | null {
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", ...personPath().split(":")];
  for (const d of dirs) {
    if (!d) continue;
    const candidate = join(d, "op");
    try { if (statSync(candidate).isFile() && sound(candidate)) return candidate; } catch { /* next */ }
  }
  return null;
}

function normalizeDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const u = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    const host = u.hostname.replace(/\.$/, "");
    if (/^\[[0-9a-f:.]+\]$/.test(host)) return host; // an IPv6 literal: its exact host only
    if (!host || host.includes("..") || !/^[a-z0-9.-]+$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

/**
 * A host's registrable domain under the full Public Suffix List, private suffixes included (github.io, vercel.app,
 * s3.amazonaws.com, pages.dev…, so one customer's site never matches another's), or null when there is none or it's
 * ambiguous: an IP, a bare public suffix, localhost, or a TLD the list doesn't know.
 */
function registrableDomain(host: string): string | null {
  const parsed = parse(host, { allowPrivateDomains: true });
  if (parsed.isIp !== false || !(parsed.isIcann || parsed.isPrivate) || parsed.hostname !== host) return null;
  return parsed.domain;
}

/**
 * Strict domain check between a CDP-verified tab origin and a 1Password item's domains.
 * - Requires `https:` (or `http:` strictly on `localhost` / `127.0.0.1`).
 * - Matches the exact hostname, or any host under the same registrable domain (eTLD+1 by the Public Suffix List) when
 *   the item's domain has one: `idmsa.apple.com` matches `developer.apple.com`, never `badapple.com`, and
 *   `a.github.io` never matches `b.github.io`. Anything ambiguous matches its exact host only.
 */
export function domainMatchesOrigin(currentOrigin: string, itemDomains: readonly string[]): boolean {
  let url: URL;
  try { url = new URL(currentOrigin); } catch { return false; }
  const host = url.hostname.replace(/\.$/, ""); // `apple.com.` is `apple.com`, as item domains are read
  const isLocal = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) return false;
  const hostRoot = registrableDomain(host);
  return itemDomains.some(raw => {
    const allowed = normalizeDomain(raw);
    if (allowed === null) return false;
    const root = registrableDomain(allowed);
    return host === allowed || (root !== null && root === hostRoot);
  });
}

function defaultExecOp(opBin: string): (args: readonly string[], timeoutMs: number) => Promise<string> {
  return (args, timeoutMs) => new Promise((resolveRun, rejectRun) => {
    execFile(opBin, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: withoutLeadTokenEnv(process.env) }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr?.trim() || err.message || "1Password CLI failed";
        rejectRun(new Error(msg));
        return;
      }
      resolveRun(stdout);
    });
  });
}

export class CredentialBroker {
  private readonly opPath: () => string | null;
  private readonly execOpOverride: CredentialBrokerDeps["execOp"] | undefined;
  private readonly nowMs: () => number;
  private cachedList: { at: number; items: CredentialSummary[] } | null = null;

  constructor(deps: CredentialBrokerDeps = {}) {
    this.opPath = deps.opPath ?? findOpCli;
    this.execOpOverride = deps.execOp;
    this.nowMs = deps.nowMs ?? Date.now;
  }

  isAvailable(): boolean {
    return this.execOpOverride !== undefined || this.opPath() !== null;
  }

  private async runOp(args: readonly string[]): Promise<string> {
    if (this.execOpOverride) return this.execOpOverride(args, OP_TIMEOUT_MS);
    const bin = this.opPath();
    if (!bin) throw Object.assign(new Error(whyNotRun("op") ?? "1Password CLI (op) isn't installed on your Mac."), { code: "unavailable" });
    return defaultExecOp(bin)(args, OP_TIMEOUT_MS);
  }

  async listAll(): Promise<CredentialSummary[]> {
    const now = this.nowMs();
    if (this.cachedList && now - this.cachedList.at < LIST_CACHE_TTL_MS) return this.cachedList.items;
    const rawText = await this.runOp(["item", "list", "--categories", "Login", "--format", "json"]);
    let parsed: unknown;
    try { parsed = JSON.parse(rawText); } catch { throw new Error("Couldn't read 1Password login list."); }
    if (!Array.isArray(parsed)) return [];
    const items: CredentialSummary[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const id = typeof rec["id"] === "string" ? rec["id"] : "";
      const title = typeof rec["title"] === "string" ? rec["title"] : "";
      if (!ITEM_ID.test(id) || !title) continue;
      const vaultObj = rec["vault"];
      const vault = vaultObj && typeof vaultObj === "object" && typeof (vaultObj as Record<string, unknown>)["name"] === "string"
        ? String((vaultObj as Record<string, unknown>)["name"]) : "Personal";
      const domains: string[] = [];
      if (Array.isArray(rec["urls"])) {
        for (const u of rec["urls"]) {
          const href = u && typeof u === "object" ? (u as Record<string, unknown>)["href"] : null;
          const d = typeof href === "string" ? normalizeDomain(href) : null;
          if (d && !domains.includes(d)) domains.push(d);
        }
      }
      items.push({ id, title: title.slice(0, 120), vault: vault.slice(0, 80), domains, hasOtp: true });
    }
    this.cachedList = { at: now, items };
    return items;
  }

  /** Lists 1Password logins matching the CDP-verified origin (opaque metadata only — zero secrets). */
  async listMatching(currentOrigin: string): Promise<CredentialSummary[]> {
    if (!this.isAvailable()) return [];
    const all = await this.listAll();
    return all.filter(item => domainMatchesOrigin(currentOrigin, item.domains));
  }

  /**
   * Fetches one field strictly for host-side CDP injection after verifying the item's domain matches `currentOrigin`.
   * NEVER return the result of this method over RPC or to any LLM!
   */
  async fetchFieldForOrigin(itemId: string, currentOrigin: string, field: CredentialField): Promise<string> {
    if (!ITEM_ID.test(itemId)) throw Object.assign(new Error("Invalid 1Password item id."), { code: "invalid_params" });
    const all = await this.listAll();
    const item = all.find(one => one.id === itemId);
    if (!item) throw Object.assign(new Error("That 1Password login wasn't found."), { code: "not_found" });
    if (!domainMatchesOrigin(currentOrigin, item.domains)) {
      throw Object.assign(
        new Error(`Refused: "${item.title}" doesn't match the current page's origin (${currentOrigin}).`),
        { code: "origin_mismatch" }
      );
    }
    if (field === "otp") {
      const code = (await this.runOp(["item", "get", itemId, "--otp"])).trim();
      if (!code) throw Object.assign(new Error("No one-time code is set up on that 1Password item."), { code: "not_found" });
      return code;
    }
    const raw = await this.runOp(["item", "get", itemId, "--fields", `type=${field === "password" ? "concealed" : "text"},purpose=${field.toUpperCase()}`, "--reveal", "--format", "json"]);
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    // Handle single field object or array of fields returned by `op`
    const extract = (node: unknown): string | null => {
      if (!node || typeof node !== "object") return null;
      if (Array.isArray(node)) {
        for (const item of node) { const found = extract(item); if (found) return found; }
        return null;
      }
      const rec = node as Record<string, unknown>;
      if (typeof rec["value"] === "string" && rec["value"].length > 0) return rec["value"];
      return null;
    };
    const value = extract(parsed);
    if (value) return value;
    // Fallback by standard label
    const fallback = (await this.runOp(["item", "get", itemId, "--fields", `label=${field}`, "--reveal"])).trim();
    if (!fallback) throw Object.assign(new Error(`No ${field} stored on "${item.title}".`), { code: "not_found" });
    return fallback;
  }
}
