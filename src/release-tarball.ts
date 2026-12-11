/**
 * Verified release metadata and tarball resolution for `toolroll update` (rm-142, rm-163).
 *
 * Trust rule (non-negotiable):
 * - The npm registry packument for the exact target version is the ONLY trust anchor
 *   (`version`, `dist.tarball`, strict `sha512-...` `dist.integrity`, and `dist.attestations`).
 * - Metadata must come over HTTPS from an exact allowlisted npm-owned host (`registry.npmjs.org`),
 *   with no embedded credentials, non-default port, or untrusted redirect. Fresh reads try the
 *   exact-version endpoint with `Cache-Control: no-cache`, `Pragma: no-cache`, and a cache-busting
 *   query first, then fall back to the normal registry read when the fresh endpoint is unavailable.
 *   (npm's `replicate.npmjs.com/<pkg>` endpoint is not documented in this repo or bundled npm docs
 *   and was retired by npm for package documents, so it is neither requested nor allowlisted.)
 * - A version npm does not list is NEVER downloaded or installed.
 * - When npm's CDN does not serve the tarball yet (HTTP 404/410/502/503/504), the updater
 *   may download the exact release tarball from the pinned GitHub release URL
 *   (`https://github.com/ap9000/toolroll/releases/download/v<version>/toolroll-<version>.tgz`).
 * - Downloaded bytes MUST match npm's `dist.integrity` (SHA-512) and pass npm's Sigstore
 *   provenance verification. The GitHub release manifest is only a convenience and is never
 *   trusted as a hash source.
 * - Any mismatch, missing/non-sha512 integrity, partial download, untrusted redirect, or
 *   GitHub failure refuses the GitHub source, discards the bytes, and falls back to waiting
 *   for npm.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NAME } from "./names.js";
import { REGISTRY } from "./releases.js";

const GITHUB_RELEASE_BASE = "https://github.com/ap9000/toolroll/releases/download";
const STRICT_VERSION = /^\d+\.\d+\.\d+$/;
/** Exact 64-byte SHA-512 SRI integrity string (88 base64 characters ending in `==`). */
const STRICT_SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 120_000;
const METADATA_TIMEOUT_MS = 30_000;
const UNAVAILABLE_STATUSES = new Set([404, 410, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * Exact allowlist of npm-owned HTTPS hosts trusted as metadata anchors.
 * npm's CouchDB replication endpoint (`replicate.npmjs.com/<pkg>`) is not documented in this
 * repo or the installed npm docs (and npm retired package-doc reads there), so only
 * `registry.npmjs.org` is trusted.
 */
export const ALLOWED_NPM_METADATA_HOSTS: ReadonlySet<string> = new Set([
  "registry.npmjs.org",
]);
const ALLOWED_GITHUB_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

/** Thrown when npm's CDN does not serve a listed tarball yet (404/410/502/503/504). */
export class TarballUnavailableError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TarballUnavailableError";
    this.status = status;
  }
}

type StrictTarballFetchResult =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; kind: "unavailable" | "partial" | "error"; status?: number; reason: string };

type VerifiedTarballResolution =
  | { ok: true; bytes: Uint8Array; source: "npm" | "github" }
  | { ok: false; cancelled?: true; reason: string };

type ReleaseMetadata = {
  version: string;
  tarball: string;
  integrity: string;
};

type ReleaseWithIntegrityResolution<T extends ReleaseMetadata> =
  | { ok: true; release: T; remainingWaitMs: number }
  | { ok: false; cancelled?: true; reason: string };

/**
 * Read npm registry metadata for `version` and validate shape/provenance via `validateRelease`.
 *
 * When npm metadata lists `version` but lacks a valid strict `sha512-...` `dist.integrity`,
 * NEVER use the GitHub mirror: keep retrying npm metadata on the existing schedule (`pollMs`
 * up to `waitMs`, respecting `cancelled`) until valid integrity appears or the deadline expires.
 */
export async function resolveReleaseWithIntegrity<T extends ReleaseMetadata>(
  version: string,
  deps: {
    fetchRelease: (version: string) => Promise<T>;
    validateRelease: (release: T) => void;
    now: () => Date;
    sleep: (ms: number) => Promise<void>;
    waitMs: number;
    pollMs: number;
    cancelled?: () => boolean;
  },
): Promise<ReleaseWithIntegrityResolution<T>> {
  const started = deps.now().getTime();
  const maxWaitMs = Math.max(0, deps.waitMs);
  const pollMs = Math.max(10, deps.pollMs);
  let sleptMs = 0;

  for (;;) {
    if (deps.cancelled?.() === true) return { ok: false, cancelled: true, reason: "cancelled" };
    const release = await deps.fetchRelease(version);
    deps.validateRelease(release);
    const elapsed = Math.max(deps.now().getTime() - started, sleptMs);
    if (isStrictSha512Integrity(release.integrity)) {
      return { ok: true, release, remainingWaitMs: Math.max(0, maxWaitMs - elapsed) };
    }
    const remaining = maxWaitMs - elapsed;
    if (remaining <= 0) {
      return {
        ok: false,
        reason: `Toolroll ${version} has no valid sha512 integrity in the npm registry metadata. Nothing was changed.`,
      };
    }
    const step = Math.min(pollMs, remaining);
    await deps.sleep(step);
    sleptMs += step;
  }
}

/** Whether `value` is a strict `sha512-<86 base64>==` SRI integrity string. */
export function isStrictSha512Integrity(value: unknown): value is string {
  return typeof value === "string" && STRICT_SHA512_SRI.test(value);
}

/** Constant-time check that `bytes` hash to `expectedIntegrity` (strict `sha512-...` SRI only). */
export function sha512MatchesIntegrity(bytes: Uint8Array, expectedIntegrity: string): boolean {
  if (!isStrictSha512Integrity(expectedIntegrity)) return false;
  const expected = Buffer.from(expectedIntegrity.slice("sha512-".length), "base64");
  if (expected.length !== 64) return false;
  const actual = createHash("sha512").update(bytes).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Whether `url` is HTTPS with no embedded credentials or non-default port on an exact allowlisted npm metadata host. */
export function isAllowedNpmMetadataUrl(url: string): boolean {
  if (typeof url !== "string" || url === "") return false;
  try {
    const target = new URL(url);
    return target.protocol === "https:"
      && target.port === ""
      && target.username === ""
      && target.password === ""
      && ALLOWED_NPM_METADATA_HOSTS.has(target.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Whether `url` is HTTPS with no embedded credentials on the exact allowlisted npm registry origin. */
export function isAllowedNpmTarballUrl(url: string, registry = REGISTRY): boolean {
  if (!isAllowedNpmMetadataUrl(registry)) return false;
  try {
    const target = new URL(url);
    const base = new URL(registry);
    return target.protocol === "https:" && base.protocol === "https:"
      && target.origin === base.origin && target.username === "" && target.password === "";
  } catch {
    return false;
  }
}

type NpmReleaseMetadata = {
  version: string;
  tarball: string;
  integrity: string;
  attestations: string | null;
};

type NpmMetadataFetchResult =
  | { ok: true; release: NpmReleaseMetadata; source: "bypass" | "registry"; url: string }
  | { ok: false; kind: "untrusted-host" | "http" | "network" | "parse"; status?: number; url: string; reason: string };

type RawVersionManifest = {
  name?: unknown;
  version?: unknown;
  dist?: {
    tarball?: unknown;
    integrity?: unknown;
    attestations?: { url?: unknown };
  };
};

function defaultCacheBust(): string {
  return `${Date.now()}-${randomBytes(4).toString("hex")}`;
}

function redirectTargetUntrusted(response: Response, currentUrl: string): string | null {
  const location = response.headers.get("location");
  if (location === null || location.trim() === "") return null;
  try {
    const next = new URL(location, currentUrl).href;
    return isAllowedNpmMetadataUrl(next) ? null : next;
  } catch {
    return location;
  }
}

/**
 * Fetch exact-version release metadata from npm with CDN bypass first, falling back to the normal
 * registry read when the bypass request is unavailable:
 *   1. `https://registry.npmjs.org/<pkg>/<version>?_=<bust>` with `Cache-Control: no-cache` and
 *      `Pragma: no-cache`;
 *   2. Normal `https://registry.npmjs.org/<pkg>/<version>` read.
 *
 * Trust rule (non-negotiable):
 * - Every request URL, response URL, and `dist.tarball` must stay on an exact allowlisted npm-owned
 *   HTTPS host (`ALLOWED_NPM_METADATA_HOSTS`), with no credentials, non-default port, or untrusted
 *   redirect. Untrusted hosts are refused immediately without falling back.
 */
export async function fetchNpmReleaseMetadata(
  version: string,
  options: {
    pkg?: string;
    registry?: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    cacheBust?: () => string;
  } = {},
): Promise<NpmMetadataFetchResult> {
  const pkg = options.pkg ?? NAME;
  const registry = (options.registry ?? REGISTRY).replace(/\/+$/, "");
  const fetcher = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? METADATA_TIMEOUT_MS;
  const bust = (options.cacheBust ?? defaultCacheBust)();

  if (!STRICT_VERSION.test(version)) {
    return { ok: false, kind: "parse", url: "", reason: `${version} is not a release version (x.y.z). Nothing was changed.` };
  }

  const normalUrl = `${registry}/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}`;
  const bypassUrl = `${normalUrl}?_=${encodeURIComponent(bust)}`;
  if (!isAllowedNpmMetadataUrl(normalUrl) || !isAllowedNpmMetadataUrl(bypassUrl)) {
    return {
      ok: false,
      kind: "untrusted-host",
      url: normalUrl,
      reason: `The npm metadata host is not allowlisted (${normalUrl.slice(0, 120)}). Nothing was changed.`,
    };
  }

  const readEndpoint = async (
    url: string,
    source: "bypass" | "registry",
  ): Promise<NpmMetadataFetchResult | { fallback: true }> => {
    let response: Response;
    try {
      response = await fetcher(url, {
        headers: source === "bypass"
          ? { accept: "application/json", "cache-control": "no-cache", pragma: "no-cache" }
          : { accept: "application/json" },
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (source === "bypass") return { fallback: true };
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, kind: "network", url, reason: `${url} could not be reached (${detail}). Nothing was changed.` };
    }

    if (typeof response.url === "string" && response.url !== "" && !isAllowedNpmMetadataUrl(response.url)) {
      await response.body?.cancel().catch(() => {});
      return {
        ok: false,
        kind: "untrusted-host",
        url: response.url,
        reason: `The npm metadata response came from an untrusted host (${response.url.slice(0, 120)}). Nothing was changed.`,
      };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => {});
      const untrusted = redirectTargetUntrusted(response, url);
      if (untrusted !== null) {
        return {
          ok: false,
          kind: "untrusted-host",
          status: response.status,
          url: untrusted,
          reason: `The npm metadata request redirected to an untrusted host (${untrusted.slice(0, 120)}). Nothing was changed.`,
        };
      }
      if (source === "bypass") return { fallback: true };
      return { ok: false, kind: "http", status: response.status, url, reason: `${url} redirected unexpectedly (${response.status}). Nothing was changed.` };
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (source === "bypass") return { fallback: true };
      return { ok: false, kind: "http", status: response.status, url, reason: `${url} answered ${response.status}. Nothing was changed.` };
    }

    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      if (source === "bypass") return { fallback: true };
      return { ok: false, kind: "parse", url, reason: `${url} returned unreadable metadata JSON. Nothing was changed.` };
    }

    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      if (source === "bypass") return { fallback: true };
      return { ok: false, kind: "parse", url, reason: `${url} returned invalid metadata JSON. Nothing was changed.` };
    }

    const body = raw as RawVersionManifest;
    if (source === "bypass" && typeof body.version !== "string") {
      return { fallback: true };
    }
    if (body.name !== undefined && body.name !== pkg) {
      return {
        ok: false,
        kind: "parse",
        url,
        reason: `The registry answered with package ${String(body.name)}, not ${pkg}. Nothing was changed.`,
      };
    }

    const dist = body.dist !== null && typeof body.dist === "object" && !Array.isArray(body.dist) ? body.dist : undefined;
    const tarball = typeof dist?.tarball === "string" ? dist.tarball : "";
    if (tarball !== "" && !isAllowedNpmTarballUrl(tarball, registry)) {
      return {
        ok: false,
        kind: "untrusted-host",
        url: tarball,
        reason: "The package is not hosted on the npm registry. Nothing was changed.",
      };
    }

    const attestations = dist?.attestations !== null && typeof dist?.attestations === "object" && typeof dist.attestations.url === "string"
      ? dist.attestations.url
      : null;

    return {
      ok: true,
      source,
      url,
      release: {
        version: typeof body.version === "string" ? body.version : "",
        tarball,
        integrity: typeof dist?.integrity === "string" ? dist.integrity : "",
        attestations,
      },
    };
  };

  const bypassed = await readEndpoint(bypassUrl, "bypass");
  if (!("fallback" in bypassed)) return bypassed;
  const fallback = await readEndpoint(normalUrl, "registry");
  if ("fallback" in fallback) {
    return { ok: false, kind: "network", url: normalUrl, reason: `${normalUrl} could not be read. Nothing was changed.` };
  }
  return fallback;
}

/** Whether `url` is HTTPS with no embedded credentials on an allowlisted GitHub release asset host. */
export function isAllowedGithubDownloadUrl(url: string): boolean {
  try {
    const target = new URL(url);
    return target.protocol === "https:"
      && target.username === "" && target.password === ""
      && ALLOWED_GITHUB_DOWNLOAD_HOSTS.has(target.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Pinned GitHub release asset URL for a validated release version (`x.y.z`). */
export function githubReleaseTarballUrl(version: string): string {
  if (!STRICT_VERSION.test(version)) throw new Error(`${version} is not a release version (x.y.z).`);
  return `${GITHUB_RELEASE_BASE}/v${version}/${NAME}-${version}.tgz`;
}

/**
 * Download tarball bytes strictly:
 * - validates every URL (and every redirect hop, when allowed) against `allowedUrl`;
 * - sends no credentials or referrer;
 * - requires HTTP 200 (refuses HTTP 206 partial content and all other non-200 responses);
 * - enforces Content-Length exact match when present, non-empty body, and `MAX_TARBALL_BYTES`.
 */
export async function fetchStrictTarball(
  url: string,
  options: {
    allowedUrl: (candidate: string) => boolean;
    allowRedirects: boolean;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<StrictTarballFetchResult> {
  const fetcher = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let current = url;
  let response: Response;

  for (let hops = 0; ; hops += 1) {
    if (!options.allowedUrl(current)) {
      return { ok: false, kind: "error", reason: `download URL rejected (${current.slice(0, 120)})` };
    }
    try {
      response = await fetcher(current, {
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return { ok: false, kind: "error", reason: error instanceof Error ? error.message : String(error) };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      if (!options.allowRedirects) {
        return { ok: false, kind: "error", status: response.status, reason: `unexpected redirect (HTTP ${response.status})` };
      }
      if (hops >= MAX_REDIRECTS) {
        return { ok: false, kind: "error", status: response.status, reason: "too many redirects" };
      }
      const location = response.headers.get("location");
      if (location === null || location.trim() === "") {
        return { ok: false, kind: "error", status: response.status, reason: "redirect missing Location header" };
      }
      let next: string;
      try {
        next = new URL(location, current).href;
      } catch {
        return { ok: false, kind: "error", status: response.status, reason: "malformed redirect Location" };
      }
      if (!options.allowedUrl(next)) {
        return { ok: false, kind: "error", status: response.status, reason: `redirect target rejected (${next.slice(0, 120)})` };
      }
      current = next;
      continue;
    }
    break;
  }

  if (UNAVAILABLE_STATUSES.has(response.status)) {
    return { ok: false, kind: "unavailable", status: response.status, reason: `HTTP ${response.status}` };
  }
  if (response.status === 206) {
    return { ok: false, kind: "partial", status: 206, reason: "partial download (HTTP 206)" };
  }
  if (response.status !== 200) {
    return { ok: false, kind: "error", status: response.status, reason: `HTTP ${response.status}` };
  }

  let expectedLength: number | null = null;
  const rawLength = response.headers.get("content-length");
  if (rawLength !== null && rawLength.trim() !== "") {
    const trimmed = rawLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, kind: "partial", reason: "invalid Content-Length header" };
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { ok: false, kind: "partial", reason: "empty or invalid Content-Length header" };
    }
    if (parsed > MAX_TARBALL_BYTES) {
      return { ok: false, kind: "error", reason: `download size ${parsed} exceeds limit` };
    }
    expectedLength = parsed;
  }

  let bytes: Uint8Array;
  try {
    if (response.body !== null && response.body !== undefined) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const rawChunk of response.body) {
        const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
        total += chunk.byteLength;
        if (total > MAX_TARBALL_BYTES) {
          await response.body.cancel().catch(() => {});
          return { ok: false, kind: "error", reason: "download stream exceeds size limit" };
        }
        chunks.push(chunk);
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_TARBALL_BYTES) {
        return { ok: false, kind: "error", reason: "download exceeds size limit" };
      }
    }
  } catch (error) {
    return { ok: false, kind: "partial", reason: `partial download (${error instanceof Error ? error.message : String(error)})` };
  }

  if (bytes.byteLength === 0) {
    return { ok: false, kind: "partial", reason: "empty download" };
  }
  if (expectedLength !== null && bytes.byteLength !== expectedLength) {
    return { ok: false, kind: "partial", reason: `partial download (${bytes.byteLength} of ${expectedLength} bytes)` };
  }
  return { ok: true, bytes };
}

/**
 * Resolve verified tarball bytes for a release already listed in the npm registry packument.
 *
 * 1. Requires valid version, strict sha512 `release.integrity`, and npm registry `release.tarball`.
 * 2. Tries npm tarball URL first; on matching sha512 returns `{ ok: true, bytes, source: "npm" }`.
 *    On tampered 200 bytes from npm, refuses immediately.
 * 3. When npm tarball isn't served yet (`TarballUnavailableError`), tries the pinned GitHub
 *    release asset (when `downloadGithub` is provided) and accepts it ONLY if its sha512 matches
 *    npm's `release.integrity`.
 * 4. If GitHub is refused (mismatch, partial download, unreachable, error), discards GitHub bytes
 *    and falls back to waiting for npm up to `waitMs`.
 */
export async function resolveVerifiedTarball(
  release: { version: string; tarball: string; integrity: string },
  deps: {
    downloadNpm: (url: string) => Promise<Uint8Array>;
    downloadGithub?: (url: string) => Promise<Uint8Array>;
    now: () => Date;
    sleep: (ms: number) => Promise<void>;
    waitMs: number;
    pollMs: number;
    cancelled?: () => boolean;
  },
): Promise<VerifiedTarballResolution> {
  if (!STRICT_VERSION.test(release.version)) {
    return { ok: false, reason: `${release.version} is not a release version (x.y.z). Nothing was changed.` };
  }
  if (!isStrictSha512Integrity(release.integrity)) {
    return { ok: false, reason: `Toolroll ${release.version} has no valid sha512 integrity in the npm registry metadata. Nothing was changed.` };
  }
  if (!isAllowedNpmTarballUrl(release.tarball, REGISTRY)) {
    return { ok: false, reason: "The package is not hosted on the npm registry. Nothing was changed." };
  }

  const verifyNpmBytes = (bytes: Uint8Array): VerifiedTarballResolution => {
    if (bytes.byteLength === 0 || !sha512MatchesIntegrity(bytes, release.integrity)) {
      return { ok: false, reason: "The downloaded package does not match the registry's checksum. Nothing was changed." };
    }
    return { ok: true, bytes, source: "npm" };
  };

  let npmLastError: string;
  try {
    return verifyNpmBytes(await deps.downloadNpm(release.tarball));
  } catch (error) {
    if (!(error instanceof TarballUnavailableError)) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    npmLastError = error.message;
  }

  // npm CDN does not serve the tarball yet while the npm packument already lists version + dist.integrity.
  // Try the pinned GitHub release asset once; ONLY npm's dist.integrity can authorize those bytes.
  let githubNote: string | null = null;
  if (deps.downloadGithub !== undefined) {
    const githubUrl = githubReleaseTarballUrl(release.version);
    try {
      const ghBytes = await deps.downloadGithub(githubUrl);
      if (ghBytes.byteLength === 0) {
        githubNote = "GitHub release asset was empty (refused)";
      } else if (!sha512MatchesIntegrity(ghBytes, release.integrity)) {
        githubNote = "GitHub release asset did not match the npm registry's sha512 integrity (refused)";
      } else {
        return { ok: true, bytes: ghBytes, source: "github" };
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      githubNote = `GitHub release asset refused (${detail.replace(/\s*Nothing was changed\.?$/, "")})`;
    }
  }

  // GitHub mirror was refused or unavailable: fall back to waiting for npm.
  const started = deps.now().getTime();
  const maxWaitMs = Math.max(0, deps.waitMs);
  const pollMs = Math.max(10, deps.pollMs);
  let sleptMs = 0;
  for (;;) {
    if (deps.cancelled?.() === true) return { ok: false, cancelled: true, reason: "cancelled" };
    const elapsed = Math.max(deps.now().getTime() - started, sleptMs);
    const remaining = maxWaitMs - elapsed;
    if (remaining <= 0) break;
    const step = Math.min(pollMs, remaining);
    await deps.sleep(step);
    sleptMs += step;
    if (deps.cancelled?.() === true) return { ok: false, cancelled: true, reason: "cancelled" };
    try {
      return verifyNpmBytes(await deps.downloadNpm(release.tarball));
    } catch (error) {
      if (!(error instanceof TarballUnavailableError)) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      npmLastError = error.message;
    }
  }

  const baseReason = npmLastError.replace(/\s*Nothing was changed\.?$/, "").replace(/\.$/, "");
  const suffix = githubNote === null ? "" : `; ${githubNote}`;
  return { ok: false, reason: `${baseReason}${suffix}. Nothing was changed.` };
}
