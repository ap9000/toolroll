#!/usr/bin/env node
/**
 * Poll the public npm registry after `npm publish` until the exact published tarball is verified
 * and installable (rm-142, rm-163):
 *   1. Try reading exact-version metadata with CDN bypass first:
 *      `https://registry.npmjs.org/<pkg>/<version>?_=<bust>` with `Cache-Control: no-cache` and
 *      `Pragma: no-cache`, falling back to the normal abbreviated install packument
 *      (`Accept: application/vnd.npm.install-v1+json`, requiring `dist-tags.latest === <version>`
 *      unless `--any-version` is set) when the fresh endpoint is unavailable. Every metadata
 *      request/response URL and `dist.tarball` must stay on an exact allowlisted npm-owned HTTPS
 *      host (`registry.npmjs.org`, no credentials, default port, no untrusted redirects).
 *   2. Both fresh and normal metadata MUST carry a strict `sha512-...` `dist.integrity` (identical to the
 *      updater, even when Publish's `--sha256` is supplied); missing/empty/non-sha512 integrity in fresh
 *      metadata falls back to the normal registry read and stays not ready until strict `sha512` appears.
 *      Fetching the tarball URL must return HTTP 200 (complete body matching Content-Length) whose bytes
 *      ALWAYS match npm's `dist.integrity` (strict `sha512-...`) and `--sha256` when supplied;
 *   3. With `--allow-github-mirror`, when npm metadata already lists `<version>` with a valid `sha512` `dist.integrity`
 *      but npm's CDN tarball is not served yet (404/410/502/503/504 or request failure), downloads the exact release
 *      tarball from `https://github.com/<repo>/releases/download/v<version>/<pkg>-<version>.tgz` and accepts it ONLY
 *      when its SHA-512 matches npm's `dist.integrity` (and `--sha256` when supplied). Any mismatch,
 *      partial download, untrusted redirect, or error refuses the GitHub mirror and falls back to waiting for npm.
 *      Never installs or accepts a version npm does not list, and never treats a GitHub manifest as a trust anchor.
 *   4. With `--measure`, polls both the fresh exact-version metadata endpoint and the normal CDN
 *      packument and prints when each first lists `<version>` (plus the fresh lead time in seconds).
 *
 * Exits 0 only when the exact tarball is verified (or both endpoints listed matching metadata in `--measure` mode);
 * exits 1 on timeout, digest mismatch, or untrusted registry responses (emitting a GitHub error and recording the
 * failure in `$GITHUB_STEP_SUMMARY`). Never fails open: recovery resumes the verification job without republishing.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_GITHUB_REPO = "ap9000/toolroll";
const DEFAULT_TIMEOUT_SECONDS = 720;
const DEFAULT_INTERVAL_SECONDS = 10;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SHA256 = /^[0-9a-f]{64}$/;
const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
const GITHUB_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STRICT_SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const UNAVAILABLE_STATUSES = new Set([404, 410, 502, 503, 504]);
/**
 * Exact allowlist of npm-owned HTTPS hosts trusted as metadata anchors.
 * npm's CouchDB replication endpoint (`replicate.npmjs.com/<pkg>`) is not documented in this
 * repo or bundled npm docs (and npm retired package-doc reads there), so only
 * `registry.npmjs.org` is trusted.
 */
export const ALLOWED_NPM_METADATA_HOSTS = new Set([
  "registry.npmjs.org",
]);
const GITHUB_ASSET_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

/** Strip newlines and GitHub workflow-command markers from diagnostic strings. */
function cleanMessage(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").replace(/::/g, ": :").trim().slice(0, 240);
}

/** Strict single-algorithm SHA-512 SRI integrity (`sha512-<86 base64 chars>==`). */
function isStrictSha512Integrity(integrity) {
  return typeof integrity === "string" && STRICT_SHA512_SRI.test(integrity);
}

/** Constant-time SHA-512 comparison against an npm `dist.integrity` string. */
function sha512MatchesIntegrity(bytes, expectedIntegrity) {
  if (!isStrictSha512Integrity(expectedIntegrity)) return false;
  const expected = Buffer.from(expectedIntegrity.slice("sha512-".length), "base64");
  if (expected.length !== 64) return false;
  const actual = createHash("sha512").update(bytes).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Constant-time SHA-256 comparison against a 64-char hex digest. */
function sha256MatchesHex(bytes, expectedHex) {
  if (!SHA256.test(expectedHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const actual = createHash("sha256").update(bytes).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Verify a metadata URL is HTTPS with no embedded credentials or non-default port on an exact allowlisted npm host. */
export function isAllowedNpmMetadataUrl(url) {
  if (typeof url !== "string" || url === "") return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return target.protocol === "https:"
    && target.port === ""
    && target.username === ""
    && target.password === ""
    && ALLOWED_NPM_METADATA_HOSTS.has(target.hostname.toLowerCase());
}

/** Verify a tarball URL is HTTPS with no embedded credentials on the exact allowlisted registry origin. */
export function isAllowedTarballUrl(tarballUrl, registryUrl = DEFAULT_REGISTRY) {
  if (typeof tarballUrl !== "string" || tarballUrl === "") return false;
  if (!isAllowedNpmMetadataUrl(registryUrl)) return false;
  let target, base;
  try {
    target = new URL(tarballUrl);
    base = new URL(registryUrl);
  } catch {
    return false;
  }
  return target.protocol === "https:" && base.protocol === "https:"
    && target.origin === base.origin
    && target.username === "" && target.password === "";
}

/** Verify a GitHub release download or redirect target is HTTPS with no credentials on an allowlisted host. */
export function isAllowedGithubDownloadUrl(tarballUrl) {
  if (typeof tarballUrl !== "string" || tarballUrl === "") return false;
  let target;
  try {
    target = new URL(tarballUrl);
  } catch {
    return false;
  }
  return target.protocol === "https:"
    && target.username === "" && target.password === ""
    && GITHUB_ASSET_HOSTS.has(target.hostname);
}

function githubReleaseTarballUrl(version, pkg, repo) {
  if (pkg !== "toolroll" || !RELEASE_VERSION.test(version) || !GITHUB_REPO.test(repo)) return null;
  return `https://github.com/${repo}/releases/download/v${version}/${pkg}-${version}.tgz`;
}

function parseContentLength(header) {
  if (header === null || header === undefined || header === "") return null;
  const trimmed = String(header).trim();
  if (!/^\d+$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

function writeVerifiedFile(downloadPath, bytes) {
  const dir = dirname(downloadPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.npm-cdn-wait-${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tempPath, bytes, { mode: 0o600, flag: "wx" });
    renameSync(tempPath, downloadPath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

/**
 * Download a tarball strictly:
 * - Validates every URL hop against `isAllowedUrl` (manual redirects only when `allowRedirects` is true).
 * - Requires HTTP 200 (refuses HTTP 206 Partial Content and all non-200 statuses).
 * - Verifies exact `Content-Length` when present, rejects empty (0-byte) and > MAX_TARBALL_BYTES bodies.
 */
async function downloadTarballStrict(initialUrl, { fetchImpl, allowRedirects, isAllowedUrl, label }) {
  let current = initialUrl;
  let res;
  for (let hops = 0; ; hops += 1) {
    if (!isAllowedUrl(current)) {
      return { ok: false, unavailable: false, why: `${label} URL rejected (${cleanMessage(current)})` };
    }
    try {
      res = await fetchImpl(current, {
        redirect: "manual",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      return { ok: false, unavailable: true, why: `${label} request failed (${cleanMessage(error?.message ?? error)})` };
    }
    if (res.status >= 300 && res.status < 400) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      if (!allowRedirects) {
        return { ok: false, unavailable: false, why: `${label} redirected unexpectedly (HTTP ${res.status})` };
      }
      if (hops >= MAX_REDIRECTS) {
        return { ok: false, unavailable: false, why: `${label} exceeded ${MAX_REDIRECTS} redirects` };
      }
      const location = res.headers?.get?.("location");
      if (typeof location !== "string" || location === "") {
        return { ok: false, unavailable: false, why: `${label} redirect missing Location header` };
      }
      let nextUrl;
      try { nextUrl = new URL(location, current).toString(); } catch {
        return { ok: false, unavailable: false, why: `${label} redirect URL invalid` };
      }
      if (!isAllowedUrl(nextUrl)) {
        return { ok: false, unavailable: false, why: `${label} redirect URL rejected (${cleanMessage(nextUrl)})` };
      }
      current = nextUrl;
      continue;
    }
    break;
  }

  if (res.status === 206) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: false, unavailable: false, why: `${label} answered HTTP 206 (partial content refused)` };
  }
  if (res.status !== 200) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return {
      ok: false,
      unavailable: UNAVAILABLE_STATUSES.has(res.status),
      why: `${label} answered HTTP ${res.status}`,
    };
  }

  const expectedLength = parseContentLength(res.headers?.get?.("content-length"));
  if (expectedLength !== null) {
    if (!Number.isFinite(expectedLength)) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, unavailable: false, why: `${label} returned invalid content-length` };
    }
    if (expectedLength > MAX_TARBALL_BYTES) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, unavailable: false, why: `${label} content-length ${expectedLength} exceeds limit` };
    }
    if (expectedLength === 0) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, unavailable: false, why: `${label} content-length is 0 (empty download refused)` };
    }
  }

  const chunks = [];
  let total = 0;
  try {
    if (res.body !== null && res.body !== undefined) {
      for await (const chunk of res.body) {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += part.length;
        if (total > MAX_TARBALL_BYTES) {
          return { ok: false, unavailable: false, why: `${label} stream exceeds size limit` };
        }
        chunks.push(part);
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      total = buf.length;
      if (total > MAX_TARBALL_BYTES) {
        return { ok: false, unavailable: false, why: `${label} exceeds size limit` };
      }
      chunks.push(buf);
    }
  } catch (error) {
    return { ok: false, unavailable: false, why: `${label} stream failed (${cleanMessage(error?.message ?? error)})` };
  }

  if (total === 0) {
    return { ok: false, unavailable: false, why: `${label} download was empty (0 bytes)` };
  }
  if (expectedLength !== null && total !== expectedLength) {
    return { ok: false, unavailable: false, why: `${label} download truncated (${total} of ${expectedLength} bytes)` };
  }
  return { ok: true, bytes: Buffer.concat(chunks, total) };
}

function defaultCacheBust(now) {
  return `${now()}-${randomBytes(4).toString("hex")}`;
}

function untrustedRedirectTarget(res, currentUrl) {
  const location = res.headers?.get?.("location");
  if (typeof location !== "string" || location.trim() === "") return null;
  try {
    const next = new URL(location, currentUrl).toString();
    return isAllowedNpmMetadataUrl(next) ? null : next;
  } catch {
    return location;
  }
}

/**
 * Probe npm's exact-version metadata endpoint with CDN bypass headers + cache-busting query:
 * `https://registry.npmjs.org/<pkg>/<version>?_=<bust>`.
 * Returns `{ ok: true, source: "fresh", url, tarballUrl, integrity }` or
 * `{ ok: false, kind: "untrusted-host" | "invalid" | "unavailable", why }`.
 */
async function probeFreshMetadata({
  pkg,
  version,
  registry = DEFAULT_REGISTRY,
  fetchImpl = fetch,
  now = () => Date.now(),
  cacheBust = () => defaultCacheBust(now),
}) {
  const base = registry.replace(/\/+$/, "");
  const bust = cacheBust();
  const freshUrl = `${base}/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}?_=${encodeURIComponent(bust)}`;
  if (!isAllowedNpmMetadataUrl(base) || !isAllowedNpmMetadataUrl(freshUrl)) {
    return { ok: false, kind: "untrusted-host", why: `metadata URL rejected (${cleanMessage(freshUrl)})` };
  }
  let res;
  try {
    res = await fetchImpl(freshUrl, {
      headers: {
        accept: "application/json",
        "cache-control": "no-cache",
        pragma: "no-cache",
      },
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, kind: "unavailable", why: `fresh metadata request failed (${cleanMessage(error?.message ?? error)})` };
  }
  if (typeof res.url === "string" && res.url !== "" && !isAllowedNpmMetadataUrl(res.url)) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: false, kind: "untrusted-host", why: `fresh metadata response host rejected (${cleanMessage(res.url)})` };
  }
  if (res.status >= 300 && res.status < 400) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    const bad = untrustedRedirectTarget(res, freshUrl);
    if (bad !== null) {
      return { ok: false, kind: "untrusted-host", why: `fresh metadata redirected to untrusted host (${cleanMessage(bad)})` };
    }
    return { ok: false, kind: "unavailable", why: `fresh metadata redirected unexpectedly (HTTP ${res.status})` };
  }
  if (res.status !== 200) {
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: false, kind: "unavailable", why: `fresh metadata answered HTTP ${res.status}` };
  }
  let doc;
  try { doc = await res.json(); } catch {
    return { ok: false, kind: "unavailable", why: "fresh metadata JSON unreadable" };
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc) || typeof doc.version !== "string") {
    return { ok: false, kind: "unavailable", why: "fresh metadata response is not a version manifest" };
  }
  if (doc.name !== undefined && doc.name !== pkg) {
    return { ok: false, kind: "invalid", why: `fresh metadata named package ${JSON.stringify(doc.name)}, expected ${pkg}` };
  }
  if (doc.version !== version) {
    return { ok: false, kind: "invalid", why: `fresh metadata answered version ${JSON.stringify(doc.version)}, expected ${version}` };
  }
  const tarballUrl = doc?.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl === "") {
    return { ok: false, kind: "invalid", why: `versions[${version}] missing tarball URL in fresh metadata` };
  }
  if (!isAllowedTarballUrl(tarballUrl, base)) {
    return { ok: false, kind: "untrusted-host", why: `tarball URL rejected (${cleanMessage(tarballUrl)})` };
  }
  const integrity = doc?.dist?.integrity;
  if (!isStrictSha512Integrity(integrity)) {
    return { ok: false, kind: "missing-integrity", why: `versions[${version}] missing valid sha512 dist.integrity in fresh metadata` };
  }
  return {
    ok: true,
    source: "fresh",
    url: freshUrl,
    tarballUrl,
    integrity,
  };
}

/**
 * Probe npm's normal abbreviated install packument (`https://registry.npmjs.org/<pkg>`).
 * Returns `{ ok: true, source: "cdn", url, tarballUrl, integrity }` or
 * `{ ok: false, kind: "untrusted-host" | "not-ready" | "http" | "network" | "parse", why }`.
 */
async function probeCdnMetadata({
  pkg,
  version,
  registry = DEFAULT_REGISTRY,
  requireLatest = true,
  fetchImpl = fetch,
}) {
  const base = registry.replace(/\/+$/, "");
  const packumentUrl = `${base}/${encodeURIComponent(pkg)}`;
  if (!isAllowedNpmMetadataUrl(base) || !isAllowedNpmMetadataUrl(packumentUrl)) {
    return { ok: false, kind: "untrusted-host", why: `metadata URL rejected (${cleanMessage(packumentUrl)})` };
  }
  let packRes;
  try {
    packRes = await fetchImpl(packumentUrl, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, kind: "network", why: `packument request failed (${cleanMessage(error?.message ?? error)})` };
  }
  if (typeof packRes.url === "string" && packRes.url !== "" && !isAllowedNpmMetadataUrl(packRes.url)) {
    try { await packRes.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: false, kind: "untrusted-host", why: `packument response host rejected (${cleanMessage(packRes.url)})` };
  }
  if (packRes.status >= 300 && packRes.status < 400) {
    try { await packRes.body?.cancel?.(); } catch { /* ignore */ }
    const bad = untrustedRedirectTarget(packRes, packumentUrl);
    if (bad !== null) {
      return { ok: false, kind: "untrusted-host", why: `packument redirected to untrusted host (${cleanMessage(bad)})` };
    }
    return { ok: false, kind: "http", why: `packument redirected unexpectedly (HTTP ${packRes.status})` };
  }
  if (!packRes.ok) {
    try { await packRes.body?.cancel?.(); } catch { /* ignore */ }
    return { ok: false, kind: "http", why: `packument answered HTTP ${packRes.status}` };
  }
  let doc;
  try { doc = await packRes.json(); } catch { return { ok: false, kind: "parse", why: "packument JSON unreadable" }; }
  if (requireLatest) {
    const latest = doc?.["dist-tags"]?.latest;
    if (latest !== version) {
      return { ok: false, kind: "not-ready", why: `dist-tags.latest is ${JSON.stringify(latest ?? null)}, waiting for ${version}` };
    }
  }
  const versionEntry = doc?.versions?.[version];
  if (versionEntry === undefined || versionEntry === null || typeof versionEntry !== "object") {
    return { ok: false, kind: "not-ready", why: `versions[${version}] missing in packument` };
  }
  const tarballUrl = versionEntry?.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl === "") {
    return { ok: false, kind: "not-ready", why: `versions[${version}] missing tarball URL in packument` };
  }
  if (!isAllowedTarballUrl(tarballUrl, base)) {
    return { ok: false, kind: "untrusted-host", why: `tarball URL rejected (${cleanMessage(tarballUrl)})` };
  }
  return {
    ok: true,
    source: "cdn",
    url: packumentUrl,
    tarballUrl,
    integrity: versionEntry?.dist?.integrity,
  };
}

/**
 * Single probe of npm version metadata (fresh CDN-bypass first, falling back to the normal abbreviated
 * install packument) + tarball bytes (and optionally verified GitHub release mirror).
 * Returns `{ ready: true, tarballUrl, bytes }` (plus `source`, `integrity`, and `metadataSource: "fresh"`
 * when applicable) or `{ ready: false, why }`.
 */
export async function probeNpmCdn({
  pkg,
  version,
  sha256 = "",
  registry = DEFAULT_REGISTRY,
  fetchImpl = fetch,
  allowGithubMirror = false,
  githubRepo = DEFAULT_GITHUB_REPO,
  requireLatest = true,
  downloadPath = "",
  now = () => Date.now(),
  cacheBust = () => defaultCacheBust(now),
}) {
  const base = registry.replace(/\/+$/, "");
  if (!isAllowedNpmMetadataUrl(base)) {
    return { ready: false, why: `metadata URL rejected (${cleanMessage(registry)})` };
  }

  let metadata = await probeFreshMetadata({ pkg, version, registry: base, fetchImpl, now, cacheBust });
  if (!metadata.ok) {
    if (metadata.kind === "untrusted-host" || metadata.kind === "invalid") {
      return { ready: false, why: metadata.why };
    }
    metadata = await probeCdnMetadata({ pkg, version, registry: base, requireLatest, fetchImpl });
    if (!metadata.ok) {
      return { ready: false, why: metadata.why };
    }
  }

  const { tarballUrl, integrity: npmIntegrity, source: metadataSource } = metadata;
  const freshField = metadataSource === "fresh" ? { metadataSource: "fresh" } : {};
  const hasSha256 = typeof sha256 === "string" && sha256 !== "";
  if (!isStrictSha512Integrity(npmIntegrity)) {
    // Non-negotiable trust rule (identical to updater): npm metadata MUST carry a strict sha512
    // dist.integrity before accepting either npm or GitHub bytes, even when --sha256 is supplied.
    return { ready: false, why: `versions[${version}] missing valid sha512 dist.integrity in packument` };
  }

  const npmDownload = await downloadTarballStrict(tarballUrl, {
    fetchImpl,
    allowRedirects: false,
    isAllowedUrl: url => isAllowedTarballUrl(url, base),
    label: "tarball",
  });

  if (npmDownload.ok) {
    const { bytes } = npmDownload;
    if (hasSha256 && !sha256MatchesHex(bytes, sha256)) {
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      return { ready: false, why: `tarball sha256 ${actualSha.slice(0, 12)}… != expected ${sha256.slice(0, 12)}…` };
    }
    if (!sha512MatchesIntegrity(bytes, npmIntegrity)) {
      return { ready: false, why: "tarball sha512 integrity does not match npm dist.integrity" };
    }
    if (downloadPath !== undefined && downloadPath !== "") {
      writeVerifiedFile(downloadPath, bytes);
    }
    return allowGithubMirror
      ? { ready: true, tarballUrl, bytes: bytes.length, source: "npm", integrity: npmIntegrity, ...freshField }
      : { ready: true, tarballUrl, bytes: bytes.length, integrity: npmIntegrity, ...freshField };
  }

  if (!allowGithubMirror || !npmDownload.unavailable) {
    return { ready: false, why: npmDownload.why };
  }

  const githubUrl = githubReleaseTarballUrl(version, pkg, githubRepo);
  if (githubUrl === null) {
    return { ready: false, why: `${npmDownload.why}; GitHub mirror unavailable for ${pkg}@${version}` };
  }

  const ghDownload = await downloadTarballStrict(githubUrl, {
    fetchImpl,
    allowRedirects: true,
    isAllowedUrl: isAllowedGithubDownloadUrl,
    label: "github release tarball",
  });
  if (!ghDownload.ok) {
    return { ready: false, why: `${npmDownload.why}; ${ghDownload.why} (waiting for npm)` };
  }

  // Non-negotiable trust rule: GitHub release bytes must match npm's packument dist.integrity (sha512).
  if (!sha512MatchesIntegrity(ghDownload.bytes, npmIntegrity)) {
    return { ready: false, why: `${npmDownload.why}; github release tarball sha512 does not match npm dist.integrity (refused; waiting for npm)` };
  }
  if (hasSha256 && !sha256MatchesHex(ghDownload.bytes, sha256)) {
    const actualSha = createHash("sha256").update(ghDownload.bytes).digest("hex");
    return { ready: false, why: `${npmDownload.why}; github release tarball sha256 ${actualSha.slice(0, 12)}… != expected ${sha256.slice(0, 12)}… (refused; waiting for npm)` };
  }
  if (downloadPath !== undefined && downloadPath !== "") {
    writeVerifiedFile(downloadPath, ghDownload.bytes);
  }
  return { ready: true, tarballUrl: githubUrl, bytes: ghDownload.bytes.length, source: "github", integrity: npmIntegrity, ...freshField };
}

/**
 * Poll until `probeNpmCdn` reports `ready: true` or `timeoutMs` elapses.
 * Never throws; returns `{ ready, elapsedSeconds, attempts, why?, bytes?, tarballUrl?, source?, integrity?, metadataSource? }`.
 */
export async function waitForNpmCdn({
  pkg,
  version,
  sha256 = "",
  registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
  intervalMs = DEFAULT_INTERVAL_SECONDS * 1000,
  fetchImpl = fetch,
  allowGithubMirror = false,
  githubRepo = DEFAULT_GITHUB_REPO,
  requireLatest = true,
  downloadPath = "",
  now = () => Date.now(),
  sleep = ms => new Promise(done => setTimeout(done, ms)),
  log = line => console.log(line),
  cacheBust = () => defaultCacheBust(now),
}) {
  const started = now();
  const deadline = started + Math.max(0, timeoutMs);
  let attempts = 0;
  let lastWhy = "no attempt completed";
  for (;;) {
    attempts += 1;
    const probe = await probeNpmCdn({
      pkg,
      version,
      sha256,
      registry,
      fetchImpl,
      allowGithubMirror,
      githubRepo,
      requireLatest,
      downloadPath,
      now,
      cacheBust,
    });
    const elapsedSeconds = Math.max(0, Math.round((now() - started) / 1000));
    if (probe.ready) {
      const freshField = probe.metadataSource === "fresh" ? { metadataSource: "fresh" } : {};
      return allowGithubMirror
        ? { ready: true, elapsedSeconds, attempts, bytes: probe.bytes, tarballUrl: probe.tarballUrl, source: probe.source, integrity: probe.integrity, ...freshField }
        : { ready: true, elapsedSeconds, attempts, bytes: probe.bytes, tarballUrl: probe.tarballUrl, integrity: probe.integrity, ...freshField };
    }
    lastWhy = probe.why;
    log(`npm-cdn-wait [${elapsedSeconds}s, attempt ${attempts}]: ${lastWhy}`);
    const remaining = deadline - now();
    if (remaining <= 0) {
      return { ready: false, elapsedSeconds, attempts, why: lastWhy };
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

/**
 * Measure when fresh exact-version npm metadata first lists `<pkg>@<version>` (with strict sha512
 * `dist.integrity` and allowlisted tarball host) compared with the normal CDN-cached packument read.
 * Fails closed immediately on any untrusted host or integrity disagreement between the two views.
 */
export async function measureMetadataLag({
  pkg,
  version,
  registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
  intervalMs = DEFAULT_INTERVAL_SECONDS * 1000,
  requireLatest = true,
  fetchImpl = fetch,
  now = () => Date.now(),
  sleep = ms => new Promise(done => setTimeout(done, ms)),
  log = line => console.log(line),
  cacheBust = () => defaultCacheBust(now),
}) {
  const base = registry.replace(/\/+$/, "");
  const fresh = { listed: false, elapsedSeconds: null, firstSeenAtMs: null, attempts: 0, url: null, tarballUrl: null, integrity: null, why: null };
  const cdn = { listed: false, elapsedSeconds: null, firstSeenAtMs: null, attempts: 0, url: null, tarballUrl: null, integrity: null, why: null };

  if (!isAllowedNpmMetadataUrl(base)) {
    const why = `metadata URL rejected (${cleanMessage(registry)})`;
    fresh.why = why;
    cdn.why = why;
    return { ok: false, pkg, version, fresh, cdn, leadSeconds: null, why };
  }

  const started = now();
  const deadline = started + Math.max(0, timeoutMs);

  for (;;) {
    if (!fresh.listed) {
      fresh.attempts += 1;
      const res = await probeFreshMetadata({ pkg, version, registry: base, fetchImpl, now, cacheBust });
      if (!res.ok) {
        fresh.why = res.why;
        if (res.kind === "untrusted-host") {
          return { ok: false, pkg, version, fresh, cdn, leadSeconds: null, why: res.why };
        }
      } else if (!isStrictSha512Integrity(res.integrity)) {
        fresh.why = `versions[${version}] missing valid sha512 dist.integrity in fresh metadata`;
      } else {
        fresh.listed = true;
        fresh.firstSeenAtMs = now();
        fresh.elapsedSeconds = Math.max(0, Math.round((fresh.firstSeenAtMs - started) / 1000));
        fresh.url = res.url;
        fresh.tarballUrl = res.tarballUrl;
        fresh.integrity = res.integrity;
        fresh.why = null;
        log(`npm-metadata-measure [${fresh.elapsedSeconds}s, attempt ${fresh.attempts}]: fresh listed ${pkg}@${version} (integrity ${res.integrity.slice(0, 19)}…)`);
      }
    }

    if (!cdn.listed) {
      cdn.attempts += 1;
      const res = await probeCdnMetadata({ pkg, version, registry: base, requireLatest, fetchImpl });
      if (!res.ok) {
        cdn.why = res.why;
        if (res.kind === "untrusted-host") {
          return { ok: false, pkg, version, fresh, cdn, leadSeconds: null, why: res.why };
        }
      } else if (!isStrictSha512Integrity(res.integrity)) {
        cdn.why = `versions[${version}] missing valid sha512 dist.integrity in packument`;
      } else {
        cdn.listed = true;
        cdn.firstSeenAtMs = now();
        cdn.elapsedSeconds = Math.max(0, Math.round((cdn.firstSeenAtMs - started) / 1000));
        cdn.url = res.url;
        cdn.tarballUrl = res.tarballUrl;
        cdn.integrity = res.integrity;
        cdn.why = null;
        log(`npm-metadata-measure [${cdn.elapsedSeconds}s, attempt ${cdn.attempts}]: CDN packument listed ${pkg}@${version} (integrity ${res.integrity.slice(0, 19)}…)`);
      }
    }

    if (fresh.listed && cdn.listed) {
      if (fresh.integrity !== cdn.integrity) {
        return {
          ok: false,
          pkg,
          version,
          fresh,
          cdn,
          leadSeconds: null,
          why: `fresh and CDN metadata disagree on dist.integrity for ${pkg}@${version}`,
        };
      }
      const leadSeconds = Math.round((cdn.firstSeenAtMs - fresh.firstSeenAtMs) / 1000);
      return { ok: true, pkg, version, fresh, cdn, leadSeconds };
    }

    const remaining = deadline - now();
    if (remaining <= 0) {
      const missing = [];
      if (!fresh.listed) missing.push(`fresh: ${fresh.why ?? "not listed"}`);
      if (!cdn.listed) missing.push(`CDN: ${cdn.why ?? "not listed"}`);
      return {
        ok: false,
        pkg,
        version,
        fresh,
        cdn,
        leadSeconds: null,
        why: missing.join("; "),
      };
    }
    await sleep(Math.min(intervalMs, remaining));
  }
}

const flag = (args, name) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};

const hasFlag = (args, name) => args.includes(`--${name}`);

export async function runCli(args, deps = {}) {
  const measure = hasFlag(args, "measure");
  const jsonOutput = hasFlag(args, "json");
  const pkg = flag(args, "package") ?? "";
  const version = flag(args, "version") ?? "";
  const sha256 = (flag(args, "sha256") ?? "").toLowerCase();
  const registry = flag(args, "registry") ?? DEFAULT_REGISTRY;
  const allowGithubMirror = hasFlag(args, "allow-github-mirror");
  const requireLatest = !hasFlag(args, "any-version");
  const githubRepo = flag(args, "github-repo") ?? DEFAULT_GITHUB_REPO;
  const downloadPath = flag(args, "download");
  const outputPath = flag(args, "output");
  const timeoutSeconds = Number(flag(args, "timeout-seconds") ?? DEFAULT_TIMEOUT_SECONDS);
  const intervalSeconds = Number(flag(args, "interval-seconds") ?? DEFAULT_INTERVAL_SECONDS);
  const summary = flag(args, "summary");
  const log = deps.log ?? (line => console.log(line));
  if (measure) {
    if (
      pkg === "" || version === ""
      || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0
      || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0
    ) {
      console.error("usage: npm-cdn-wait.mjs --measure --package <name> --version <ver> [--any-version] [--timeout-seconds 720] [--interval-seconds 10] [--registry <https-url>] [--summary <file>] [--json]");
      return 2;
    }
    const result = await measureMetadataLag({
      pkg,
      version,
      registry,
      requireLatest,
      timeoutMs: timeoutSeconds * 1000,
      intervalMs: intervalSeconds * 1000,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.cacheBust ? { cacheBust: deps.cacheBust } : {}),
      log: jsonOutput ? () => {} : log,
    });
    if (result.ok) {
      const line = `npm metadata measure: ${pkg}@${version} — fresh listed at ${result.fresh.elapsedSeconds}s (attempt ${result.fresh.attempts}), CDN listed at ${result.cdn.elapsedSeconds}s (attempt ${result.cdn.attempts}), fresh lead ${result.leadSeconds}s (integrity ${String(result.fresh.integrity ?? "").slice(0, 19)}…)`;
      log(jsonOutput ? JSON.stringify(result) : line);
      if (summary !== undefined && summary !== "") appendFileSync(summary, `${line}\n`);
      return 0;
    }
    const freshPart = result.fresh.listed ? `${result.fresh.elapsedSeconds}s (attempt ${result.fresh.attempts})` : `not listed (${cleanMessage(result.fresh.why)})`;
    const cdnPart = result.cdn.listed ? `${result.cdn.elapsedSeconds}s (attempt ${result.cdn.attempts})` : `not listed (${cleanMessage(result.cdn.why)})`;
    const err = `npm metadata measure failed for ${pkg}@${version} — fresh: ${freshPart}; CDN: ${cdnPart} (${cleanMessage(result.why)})`;
    log(jsonOutput ? JSON.stringify(result) : `::error::${err}`);
    if (summary !== undefined && summary !== "") appendFileSync(summary, `Error: ${err}\n`);
    return 1;
  }

  const shaInvalid = allowGithubMirror ? (sha256 !== "" && !SHA256.test(sha256)) : !SHA256.test(sha256);
  if (
    pkg === "" || version === "" || shaInvalid
    || !GITHUB_REPO.test(githubRepo)
    || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0
    || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0
  ) {
    console.error("usage: npm-cdn-wait.mjs [--measure] --package <name> --version <ver> [--sha256 <64-hex>] [--allow-github-mirror] [--any-version] [--github-repo <owner/name>] [--download <file>] [--output <file>] [--timeout-seconds 720] [--interval-seconds 10] [--registry <https-url>] [--summary <file>] [--json]");
    return 2;
  }
  const result = await waitForNpmCdn({
    pkg,
    version,
    ...(sha256 !== "" ? { sha256 } : {}),
    registry,
    allowGithubMirror,
    githubRepo,
    requireLatest,
    ...(downloadPath !== undefined && downloadPath !== "" ? { downloadPath } : {}),
    timeoutMs: timeoutSeconds * 1000,
    intervalMs: intervalSeconds * 1000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.cacheBust ? { cacheBust: deps.cacheBust } : {}),
    log,
  });
  if (result.ready) {
    if (!isStrictSha512Integrity(result.integrity)) {
      const err = `npm CDN probe succeeded without strict sha512 dist.integrity for ${pkg}@${version}`;
      log(`::error::${err}`);
      if (summary !== undefined && summary !== "") appendFileSync(summary, `Error: ${err}\n`);
      return 1;
    }
    const source = result.source === "github"
      ? "github"
      : (allowGithubMirror && downloadPath !== undefined && downloadPath !== "" && result.metadataSource === "fresh"
        ? "npm-fresh"
        : "npm");
    if (outputPath !== undefined && outputPath !== "") {
      appendFileSync(outputPath, `source=${source}\nintegrity=${result.integrity}\n`);
    }
    const digestNote = sha256 !== "" ? `sha256 ${sha256.slice(0, 12)}…` : `integrity ${String(result.integrity ?? "").slice(0, 19)}…`;
    const via = source === "github"
      ? ` (via GitHub release mirror verified against npm integrity${result.metadataSource === "fresh" ? "; fresh metadata" : ""})`
      : source === "npm-fresh"
        ? " (via npm tarball verified against fresh npm metadata)"
        : result.metadataSource === "fresh"
          ? " (fresh npm metadata)"
          : "";
    const line = `npm CDN installable: ${pkg}@${version} verified in ${result.elapsedSeconds}s (${result.attempts} probe${result.attempts === 1 ? "" : "s"}, ${result.bytes} bytes, ${digestNote})${via}`;
    log(line);
    if (summary !== undefined && summary !== "") appendFileSync(summary, `${line}\n`);
    return 0;
  }
  const err = `npm CDN did not serve verified ${pkg}@${version} within ${result.elapsedSeconds}s (${result.attempts} probes; last: ${cleanMessage(result.why)}). Re-run the verify install job to resume verification without republishing.`;
  log(`::error::${err}`);
  if (summary !== undefined && summary !== "") appendFileSync(summary, `Error: ${err}\n`);
  return 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runCli(process.argv.slice(2)));
}
