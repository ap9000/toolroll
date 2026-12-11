/**
 * Shared npm release metadata & direct-HTTPS transport helpers used by BOTH the updater
 * (`src/release-tarball.ts`, `src/releases.ts`, `src/toolroll-update.ts`) and the release gate
 * (`scripts/npm-cdn-wait.mjs`).
 *
 * Kept dependency-free at top level so `scripts/npm-cdn-wait.mjs` runs directly in raw CI checkouts
 * (`verify-install.yml`) with no `node_modules` installed, while using `undici`'s direct `Agent`
 * dispatcher whenever `undici` is available (and `node:https` with `proxyEnv: {}` otherwise).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";

export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
const STRICT_SHA512_SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const DEFAULT_METADATA_TIMEOUT_MS = 30_000;

function cleanDiag(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").replace(/::/g, ": :").trim().slice(0, 120);
}

function defaultCacheBust(now = () => Date.now()) {
  return `${now()}-${randomBytes(4).toString("hex")}`;
}

function untrustedRedirectTarget(response, currentUrl) {
  const location = response.headers?.get?.("location");
  if (typeof location !== "string" || location.trim() === "") return null;
  try {
    const next = new URL(location, currentUrl).href;
    return isAllowedNpmMetadataUrl(next) ? null : next;
  } catch {
    return location;
  }
}

/**
 * Exact allowlist of npm-owned HTTPS hosts trusted as metadata anchors.
 * npm's CouchDB replication endpoint (`replicate.npmjs.com/<pkg>`) is not documented in this
 * repo or the installed npm docs (and npm retired package-doc reads there), so only
 * `registry.npmjs.org` is trusted.
 */
export const ALLOWED_NPM_METADATA_HOSTS = new Set([
  "registry.npmjs.org",
]);

const ALLOWED_GITHUB_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
]);

/** Whether `value` is a strict `sha512-<86 base64>==` SRI integrity string. */
export function isStrictSha512Integrity(value) {
  return typeof value === "string" && STRICT_SHA512_SRI.test(value);
}

/** Constant-time check that `bytes` hash to `expectedIntegrity` (strict `sha512-...` SRI only). */
export function sha512MatchesIntegrity(bytes, expectedIntegrity) {
  if (!isStrictSha512Integrity(expectedIntegrity)) return false;
  const expected = Buffer.from(expectedIntegrity.slice("sha512-".length), "base64");
  if (expected.length !== 64) return false;
  const actual = createHash("sha512").update(bytes).digest();
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Whether `url` is HTTPS with no embedded credentials or non-default port on an exact allowlisted npm metadata host. */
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

/** Whether `url` is HTTPS with no embedded credentials on the exact allowlisted npm registry origin. */
export function isAllowedNpmTarballUrl(url, registry = DEFAULT_NPM_REGISTRY) {
  if (typeof url !== "string" || url === "") return false;
  if (!isAllowedNpmMetadataUrl(registry)) return false;
  let target;
  let base;
  try {
    target = new URL(url);
    base = new URL(registry);
  } catch {
    return false;
  }
  return target.protocol === "https:" && base.protocol === "https:"
    && target.origin === base.origin
    && target.username === "" && target.password === "";
}

/** Whether `url` is HTTPS with no embedded credentials on an allowlisted GitHub release asset host. */
export function isAllowedGithubDownloadUrl(url) {
  if (typeof url !== "string" || url === "") return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return target.protocol === "https:"
    && target.username === "" && target.password === ""
    && ALLOWED_GITHUB_DOWNLOAD_HOSTS.has(target.hostname.toLowerCase());
}

/** @type {Promise<unknown> | null} */
let directDispatcherPromise = null;
/** @type {HttpsAgent | null} */
let directNodeHttpsAgent = null;

function loadDirectHttpsDispatcher() {
  if (directDispatcherPromise === null) {
    directDispatcherPromise = import("undici").then(
      ({ Agent }) => new Agent(),
      error => {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return null;
        throw error;
      },
    );
  }
  return directDispatcherPromise;
}

function getDirectNodeHttpsAgent() {
  if (directNodeHttpsAgent === null) {
    // `proxyEnv: {}` disables Node 24+/26+ `NODE_USE_ENV_PROXY` / `--use-env-proxy` on `node:https` Agents.
    directNodeHttpsAgent = new HttpsAgent({ keepAlive: false, proxyEnv: {} });
  }
  return directNodeHttpsAgent;
}

/**
 * Zero-dependency direct HTTPS fetch fallback used when `undici` is unavailable (e.g. a raw CI checkout
 * without `node_modules`). Connects directly to the target HTTPS host using a dedicated `node:https` Agent
 * with `proxyEnv: {}`, ignoring `NODE_USE_ENV_PROXY`, `--use-env-proxy`, and `HTTP(S)_PROXY`.
 */
export async function directNodeHttpsFetch(url, init = {}) {
  const target = new URL(String(url));
  if (target.protocol !== "https:") {
    throw new TypeError(`Direct HTTPS fetch requires an https: URL (${target.protocol})`);
  }
  /** @type {Record<string, string>} */
  const headers = {};
  if (init.headers !== undefined) {
    for (const [key, value] of new Headers(init.headers).entries()) {
      headers[key] = value;
    }
  }
  const redirectMode = init.redirect ?? "error";
  const agent = getDirectNodeHttpsAgent();

  return await new Promise((resolve, reject) => {
    const req = httpsRequest(target, {
      method: init.method ?? "GET",
      headers,
      agent,
      ...(init.signal !== undefined && init.signal !== null ? { signal: init.signal } : {}),
    }, res => {
      const status = res.statusCode ?? 0;
      if (redirectMode === "error" && status >= 300 && status < 400) {
        res.resume();
        reject(new TypeError(`unexpected redirect (HTTP ${status})`));
        return;
      }
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          for (const item of value) responseHeaders.append(key, item);
        } else {
          responseHeaders.append(key, value);
        }
      }
      const noBody = NULL_BODY_STATUSES.has(status) || (status >= 300 && status < 400);
      if (noBody) res.resume();
      const body = noBody ? null : /** @type {ReadableStream<Uint8Array>} */ (Readable.toWeb(res));
      const response = new Response(body, {
        status,
        statusText: res.statusMessage ?? "",
        headers: responseHeaders,
      });
      Object.defineProperty(response, "url", { value: target.href });
      resolve(response);
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Direct HTTPS `fetch` using a proxy-ignoring dispatcher (`undici` `Agent` when installed, or
 * `directNodeHttpsFetch` with `proxyEnv: {}` when running without `node_modules`). Never obeys
 * `NODE_USE_ENV_PROXY`, `--use-env-proxy`, `HTTP_PROXY`, `HTTPS_PROXY`, or `ALL_PROXY`.
 */
export async function directFetch(url, init = {}, fetchImpl) {
  const target = new URL(String(url));
  if (target.protocol !== "https:") {
    throw new TypeError(`Direct HTTPS fetch requires an https: URL (${target.protocol})`);
  }
  const dispatcher = await loadDirectHttpsDispatcher();
  const directInit = dispatcher === null ? init : { ...init, dispatcher };
  if (fetchImpl !== undefined && fetchImpl !== fetch) {
    return await fetchImpl(url, directInit);
  }
  if (dispatcher !== null) {
    return await fetch(url, directInit);
  }
  return await directNodeHttpsFetch(url, init);
}

/**
 * Shared fresh exact-version npm metadata probe used by BOTH the updater (`src/release-tarball.ts`)
 * and the release gate (`scripts/npm-cdn-wait.mjs`) so their trust and fallback rules stay identical:
 *   - Enforces exact allowlisted HTTPS hosts (`ALLOWED_NPM_METADATA_HOSTS`), direct non-proxied HTTPS
 *     (`directFetch`), `redirect: "error"`, `credentials: "omit"`, `referrerPolicy: "no-referrer"`,
 *     and bounded timeout.
 *   - Fails closed immediately (`fallback: false`, `kind: "untrusted-host"`) on any untrusted registry
 *     host, untrusted `response.url`, redirect to an untrusted host, or untrusted `dist.tarball` host.
 *   - Falls back to the normal registry read (`fallback: true`) when fresh metadata is unavailable,
 *     names the wrong package/version, lacks a tarball URL, or lacks strict `sha512-...` `dist.integrity`.
 */
export async function probeFreshVersionMetadata({
  pkg,
  version,
  registry = DEFAULT_NPM_REGISTRY,
  fetchImpl,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  now = () => Date.now(),
  cacheBust = () => defaultCacheBust(now),
}) {
  const base = registry.replace(/\/+$/, "");
  const bust = cacheBust();
  const freshUrl = `${base}/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}?_=${encodeURIComponent(bust)}`;
  if (!isAllowedNpmMetadataUrl(base) || !isAllowedNpmMetadataUrl(freshUrl)) {
    return {
      ok: false,
      kind: "untrusted-host",
      fallback: false,
      url: freshUrl,
      reason: `metadata URL rejected (${cleanDiag(freshUrl)}). Nothing was changed.`,
    };
  }

  let response;
  try {
    response = await directFetch(freshUrl, {
      headers: {
        accept: "application/json",
        "cache-control": "no-cache",
        pragma: "no-cache",
      },
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(timeoutMs),
    }, fetchImpl);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      kind: "unavailable",
      fallback: true,
      url: freshUrl,
      reason: `fresh metadata request failed (${cleanDiag(detail)})`,
    };
  }

  if (typeof response.url === "string" && response.url !== "" && !isAllowedNpmMetadataUrl(response.url)) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    return {
      ok: false,
      kind: "untrusted-host",
      fallback: false,
      url: response.url,
      reason: `fresh metadata response came from an untrusted host (${cleanDiag(response.url)}). Nothing was changed.`,
    };
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    const untrusted = untrustedRedirectTarget(response, freshUrl);
    if (untrusted !== null) {
      return {
        ok: false,
        kind: "untrusted-host",
        fallback: false,
        status: response.status,
        url: untrusted,
        reason: `fresh metadata redirected to an untrusted host (${cleanDiag(untrusted)}). Nothing was changed.`,
      };
    }
    return {
      ok: false,
      kind: "unavailable",
      fallback: true,
      status: response.status,
      url: freshUrl,
      reason: `fresh metadata redirected unexpectedly (HTTP ${response.status})`,
    };
  }

  if (response.status !== 200) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    return {
      ok: false,
      kind: "unavailable",
      fallback: true,
      status: response.status,
      url: freshUrl,
      reason: `fresh metadata answered HTTP ${response.status}`,
    };
  }

  let raw;
  try {
    raw = await response.json();
  } catch {
    return {
      ok: false,
      kind: "unavailable",
      fallback: true,
      url: freshUrl,
      reason: "fresh metadata JSON unreadable",
    };
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      kind: "unavailable",
      fallback: true,
      url: freshUrl,
      reason: "fresh metadata response is not a version manifest",
    };
  }

  const dist = raw.dist !== null && typeof raw.dist === "object" && !Array.isArray(raw.dist) ? raw.dist : undefined;
  const tarball = typeof dist?.tarball === "string" ? dist.tarball : "";
  // Untrusted dist.tarball host always fails closed without falling back.
  if (tarball !== "" && !isAllowedNpmTarballUrl(tarball, base)) {
    return {
      ok: false,
      kind: "untrusted-host",
      fallback: false,
      url: tarball,
      reason: `tarball URL rejected (${cleanDiag(tarball)}). Nothing was changed.`,
    };
  }

  if (raw.name !== undefined && raw.name !== pkg) {
    return {
      ok: false,
      kind: "disagreement",
      fallback: true,
      url: freshUrl,
      reason: `fresh metadata named package ${JSON.stringify(raw.name)}, expected ${pkg}`,
    };
  }
  if (typeof raw.version !== "string" || raw.version !== version) {
    return {
      ok: false,
      kind: "disagreement",
      fallback: true,
      url: freshUrl,
      reason: `fresh metadata answered version ${JSON.stringify(raw.version ?? null)}, expected ${version}`,
    };
  }
  if (tarball === "") {
    return {
      ok: false,
      kind: "disagreement",
      fallback: true,
      url: freshUrl,
      reason: `versions[${version}] missing tarball URL in fresh metadata`,
    };
  }

  const attestations = dist?.attestations !== null && typeof dist?.attestations === "object" && typeof dist.attestations.url === "string"
    ? dist.attestations.url
    : null;
  const integrity = typeof dist?.integrity === "string" ? dist.integrity : "";
  if (!isStrictSha512Integrity(integrity)) {
    return {
      ok: false,
      kind: "missing-integrity",
      fallback: true,
      url: freshUrl,
      reason: `versions[${version}] missing valid sha512 dist.integrity in fresh metadata`,
      incompleteRelease: { version, tarball, integrity, attestations },
    };
  }

  return {
    ok: true,
    source: "uncached",
    url: freshUrl,
    release: { version, tarball, integrity, attestations },
  };
}
