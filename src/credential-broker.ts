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

/** Known multi-label public suffixes that must never match as a root domain. */
const MULTI_LABEL_TLDS = new Set(["co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.jp", "co.nz", "com.br", "com.cn", "co.kr"]);

export function findOpCli(): string | null {
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", ...(process.env["PATH"] ?? "").split(":")];
  for (const d of dirs) {
    if (!d) continue;
    const candidate = join(d, "op");
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return null;
}

function normalizeDomain(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const u = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
    const host = u.hostname.replace(/\.$/, "");
    if (!host || host.includes("..") || !/^[a-z0-9.-]+$/.test(host)) return null;
    return host;
  } catch {
    return null;
  }
}

function isRegistrableDomain(host: string): boolean {
  const parts = host.split(".");
  if (parts.length < 2) return false;
  if (parts.length === 2 && MULTI_LABEL_TLDS.has(host)) return false;
  return true;
}

/**
 * Strict domain check between a CDP-verified tab origin and a 1Password item's domains.
 * - Requires `https:` (or `http:` strictly on `localhost` / `127.0.0.1`).
 * - Matches exact hostname or subdomain of a registrable domain (e.g. `idmsa.apple.com` matches `apple.com`,
 *   or `developer.apple.com` matches `developer.apple.com`), never partial suffix (`badapple.com`).
 */
export function domainMatchesOrigin(currentOrigin: string, itemDomains: readonly string[]): boolean {
  let url: URL;
  try { url = new URL(currentOrigin); } catch { return false; }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const isLocal = host === "localhost" || host === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal)) return false;

  for (const raw of itemDomains) {
    const allowed = normalizeDomain(raw);
    if (allowed === null) continue;
    if (host === allowed) return true;
    if (isRegistrableDomain(allowed) && host.endsWith(`.${allowed}`)) return true;
    // Also allow sibling subdomains when the item stored a specific subdomain (e.g. login.example.com -> app.example.com)
    // ONLY if both share a valid registrable eTLD+1 root (never for bare multi-label TLDs or localhost).
    if (!isLocal) {
      const aParts = allowed.split(".");
      const hParts = host.split(".");
      if (aParts.length >= 2 && hParts.length >= 2) {
        const suffix2 = aParts.slice(-2).join(".");
        const rootLen = MULTI_LABEL_TLDS.has(suffix2) ? 3 : 2;
        if (aParts.length >= rootLen && hParts.length >= rootLen) {
          const aRoot = aParts.slice(-rootLen).join(".");
          const hRoot = hParts.slice(-rootLen).join(".");
          if (aRoot === hRoot && isRegistrableDomain(aRoot)) return true;
        }
      }
    }
  }
  return false;
}

function defaultExecOp(opBin: string): (args: readonly string[], timeoutMs: number) => Promise<string> {
  return (args, timeoutMs) => new Promise((resolveRun, rejectRun) => {
    execFile(opBin, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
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
    if (!bin) throw Object.assign(new Error("1Password CLI (op) isn't installed on your Mac."), { code: "unavailable" });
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
