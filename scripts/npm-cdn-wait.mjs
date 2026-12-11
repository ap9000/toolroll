#!/usr/bin/env node
/**
 * Poll the public npm registry after `npm publish` until the exact published tarball is verified
 * and installable:
 *   1. The abbreviated install packument (`Accept: application/vnd.npm.install-v1+json`) lists
 *      `versions[<version>].dist.tarball` on the same HTTPS registry origin (and `dist-tags.latest === <version>`
 *      unless `--any-version` is set);
 *   2. Fetching that tarball URL returns HTTP 200 (complete body matching Content-Length) whose digest matches
 *      the expected SHA-256 and/or npm's packument `dist.integrity` (strict `sha512-...`);
 *   3. With `--allow-github-mirror`, when npm metadata already lists `<version>` with a valid `sha512` `dist.integrity`
 *      but npm's CDN tarball is not served yet (404/410/502/503/504 or request failure), downloads the exact release
 *      tarball from `https://github.com/<repo>/releases/download/v<version>/<pkg>-<version>.tgz` and accepts it ONLY
 *      when its SHA-512 matches npm's `versions[<version>].dist.integrity` (and `--sha256` when supplied). Any mismatch,
 *      partial download, untrusted redirect, or error refuses the GitHub mirror and falls back to waiting for npm.
 *      Never installs or accepts a version npm does not list, and never treats a GitHub manifest as a trust anchor.
 *
 * Exits 0 only when the exact tarball is verified; exits 1 on timeout, digest mismatch,
 * or untrusted registry responses (emitting a GitHub error and recording the failure in `$GITHUB_STEP_SUMMARY`).
 * Never fails open: recovery resumes the verification job without republishing.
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

/** Verify a tarball URL is HTTPS with no embedded credentials on the exact registry origin. */
export function isAllowedTarballUrl(tarballUrl, registryUrl = DEFAULT_REGISTRY) {
  if (typeof tarballUrl !== "string" || tarballUrl === "") return false;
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

/**
 * Single probe of npm's abbreviated install packument + tarball bytes (and optionally verified GitHub release mirror).
 * Returns `{ ready: true, tarballUrl, bytes }` (plus `source` and `integrity` when `allowGithubMirror` is true)
 * or `{ ready: false, why }`.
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
}) {
  const base = registry.replace(/\/+$/, "");
  const packumentUrl = `${base}/${encodeURIComponent(pkg)}`;
  let packRes;
  try {
    packRes = await fetchImpl(packumentUrl, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ready: false, why: `packument request failed (${cleanMessage(error?.message ?? error)})` };
  }
  if (!packRes.ok) return { ready: false, why: `packument answered HTTP ${packRes.status}` };
  let doc;
  try { doc = await packRes.json(); } catch { return { ready: false, why: "packument JSON unreadable" }; }
  if (requireLatest) {
    const latest = doc?.["dist-tags"]?.latest;
    if (latest !== version) {
      return { ready: false, why: `dist-tags.latest is ${JSON.stringify(latest ?? null)}, waiting for ${version}` };
    }
  }
  const versionEntry = doc?.versions?.[version];
  if (versionEntry === undefined || versionEntry === null || typeof versionEntry !== "object") {
    return { ready: false, why: `versions[${version}] missing in packument` };
  }
  const tarballUrl = versionEntry?.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl === "") {
    return { ready: false, why: `versions[${version}] missing tarball URL in packument` };
  }
  if (!isAllowedTarballUrl(tarballUrl, base)) {
    return { ready: false, why: `tarball URL rejected (${cleanMessage(tarballUrl)})` };
  }

  const npmIntegrity = versionEntry?.dist?.integrity;
  const hasSha256 = typeof sha256 === "string" && sha256 !== "";
  const hasStrictSha512 = isStrictSha512Integrity(npmIntegrity);
  if (npmIntegrity !== undefined && npmIntegrity !== null && npmIntegrity !== "" && !hasStrictSha512) {
    // Non-empty non-sha512 / malformed integrity in npm metadata: never use the mirror; keep retrying npm.
    return { ready: false, why: `versions[${version}] missing valid sha512 dist.integrity in packument` };
  }
  if (!hasSha256 && !hasStrictSha512) {
    // Without --sha256, dist.integrity is also the only npm digest anchor: never use the mirror; keep retrying npm.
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
    if (hasStrictSha512 && !sha512MatchesIntegrity(bytes, npmIntegrity)) {
      return { ready: false, why: "tarball sha512 integrity does not match npm dist.integrity" };
    }
    if (downloadPath !== undefined && downloadPath !== "") {
      writeVerifiedFile(downloadPath, bytes);
    }
    return allowGithubMirror
      ? { ready: true, tarballUrl, bytes: bytes.length, source: "npm", ...(hasStrictSha512 ? { integrity: npmIntegrity } : {}) }
      : { ready: true, tarballUrl, bytes: bytes.length };
  }

  if (!allowGithubMirror || !npmDownload.unavailable) {
    return { ready: false, why: npmDownload.why };
  }

  // Non-negotiable trust rule: when npm metadata lacks strict sha512 dist.integrity for the version,
  // never use the GitHub mirror; keep retrying npm on the existing schedule.
  if (!hasStrictSha512) {
    return {
      ready: false,
      why: `${npmDownload.why}; versions[${version}] missing valid sha512 dist.integrity in packument (GitHub mirror refused; waiting for npm)`,
    };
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
  return { ready: true, tarballUrl: githubUrl, bytes: ghDownload.bytes.length, source: "github", integrity: npmIntegrity };
}

/**
 * Poll until `probeNpmCdn` reports `ready: true` or `timeoutMs` elapses.
 * Never throws; returns `{ ready, elapsedSeconds, attempts, why?, bytes?, tarballUrl?, source?, integrity? }`.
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
    });
    const elapsedSeconds = Math.max(0, Math.round((now() - started) / 1000));
    if (probe.ready) {
      return allowGithubMirror
        ? { ready: true, elapsedSeconds, attempts, bytes: probe.bytes, tarballUrl: probe.tarballUrl, source: probe.source, ...(probe.integrity ? { integrity: probe.integrity } : {}) }
        : { ready: true, elapsedSeconds, attempts, bytes: probe.bytes, tarballUrl: probe.tarballUrl };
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

const flag = (args, name) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
};

const hasFlag = (args, name) => args.includes(`--${name}`);

export async function runCli(args, deps = {}) {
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
  const shaInvalid = allowGithubMirror ? (sha256 !== "" && !SHA256.test(sha256)) : !SHA256.test(sha256);
  if (
    pkg === "" || version === "" || shaInvalid
    || !GITHUB_REPO.test(githubRepo)
    || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0
    || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0
  ) {
    console.error("usage: npm-cdn-wait.mjs --package <name> --version <ver> [--sha256 <64-hex>] [--allow-github-mirror] [--any-version] [--github-repo <owner/name>] [--download <file>] [--output <file>] [--timeout-seconds 720] [--interval-seconds 10] [--registry <https-url>] [--summary <file>]");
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
    log,
  });
  if (result.ready) {
    const source = result.source === "github" ? "github" : "npm";
    if (outputPath !== undefined && outputPath !== "") {
      appendFileSync(outputPath, `source=${source}\n`);
    }
    const digestNote = sha256 !== "" ? `sha256 ${sha256.slice(0, 12)}…` : `integrity ${String(result.integrity ?? "").slice(0, 19)}…`;
    const via = source === "github" ? " (via GitHub release mirror verified against npm integrity)" : "";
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
