#!/usr/bin/env node
/**
 * Poll the public npm CDN after `npm publish` until the exact published tarball is truly installable
 * by `npm i -g <pkg>` / `npx <pkg>`:
 *   1. The abbreviated install packument (`Accept: application/vnd.npm.install-v1+json`) lists
 *      `dist-tags.latest === <version>` and `versions[<version>].dist.tarball` on the same HTTPS registry origin;
 *   2. Fetching that tarball URL returns HTTP 200 whose streamed SHA-256 matches the exact packed tarball's SHA-256.
 *
 * Exits 0 only when the exact tarball is served with a matching SHA-256; exits 1 on timeout, digest mismatch,
 * or untrusted registry responses (emitting a GitHub error and recording the failure in `$GITHUB_STEP_SUMMARY`).
 * Never fails open: recovery resumes the verification job without republishing.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_TIMEOUT_SECONDS = 720;
const DEFAULT_INTERVAL_SECONDS = 10;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_TARBALL_BYTES = 256 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

/** Strip newlines and GitHub workflow-command markers from diagnostic strings. */
function cleanMessage(text) {
  return String(text ?? "").replace(/[\r\n]+/g, " ").replace(/::/g, ": :").trim().slice(0, 240);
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

/**
 * Single probe of npm's abbreviated install packument + tarball bytes.
 * Returns `{ ready: true, tarballUrl, bytes }` or `{ ready: false, why }`.
 */
export async function probeNpmCdn({
  pkg,
  version,
  sha256,
  registry = DEFAULT_REGISTRY,
  fetchImpl = fetch,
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
  const latest = doc?.["dist-tags"]?.latest;
  if (latest !== version) {
    return { ready: false, why: `dist-tags.latest is ${JSON.stringify(latest ?? null)}, waiting for ${version}` };
  }
  const tarballUrl = doc?.versions?.[version]?.dist?.tarball;
  if (typeof tarballUrl !== "string" || tarballUrl === "") {
    return { ready: false, why: `versions[${version}] missing tarball URL in packument` };
  }
  if (!isAllowedTarballUrl(tarballUrl, base)) {
    return { ready: false, why: `tarball URL rejected (${cleanMessage(tarballUrl)})` };
  }
  let tarRes;
  try {
    tarRes = await fetchImpl(tarballUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ready: false, why: `tarball request failed (${cleanMessage(error?.message ?? error)})` };
  }
  if (!tarRes.ok) return { ready: false, why: `tarball answered HTTP ${tarRes.status}` };
  const contentLength = Number(tarRes.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_TARBALL_BYTES) {
    return { ready: false, why: `tarball content-length ${contentLength} exceeds limit` };
  }
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    if (tarRes.body !== null && tarRes.body !== undefined) {
      for await (const chunk of tarRes.body) {
        bytes += chunk.length;
        if (bytes > MAX_TARBALL_BYTES) return { ready: false, why: "tarball stream exceeds size limit" };
        hash.update(chunk);
      }
    } else {
      const buf = Buffer.from(await tarRes.arrayBuffer());
      bytes = buf.length;
      if (bytes > MAX_TARBALL_BYTES) return { ready: false, why: "tarball exceeds size limit" };
      hash.update(buf);
    }
  } catch (error) {
    return { ready: false, why: `tarball stream failed (${cleanMessage(error?.message ?? error)})` };
  }
  const actualSha = hash.digest("hex");
  if (actualSha !== sha256) {
    return { ready: false, why: `tarball sha256 ${actualSha.slice(0, 12)}… != expected ${sha256.slice(0, 12)}…` };
  }
  return { ready: true, tarballUrl, bytes };
}

/**
 * Poll until `probeNpmCdn` reports `ready: true` or `timeoutMs` elapses.
 * Never throws; returns `{ ready, elapsedSeconds, attempts, why?, bytes? }`.
 */
export async function waitForNpmCdn({
  pkg,
  version,
  sha256,
  registry = DEFAULT_REGISTRY,
  timeoutMs = DEFAULT_TIMEOUT_SECONDS * 1000,
  intervalMs = DEFAULT_INTERVAL_SECONDS * 1000,
  fetchImpl = fetch,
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
    const probe = await probeNpmCdn({ pkg, version, sha256, registry, fetchImpl });
    const elapsedSeconds = Math.max(0, Math.round((now() - started) / 1000));
    if (probe.ready) {
      return { ready: true, elapsedSeconds, attempts, bytes: probe.bytes, tarballUrl: probe.tarballUrl };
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

export async function runCli(args, deps = {}) {
  const pkg = flag(args, "package") ?? "";
  const version = flag(args, "version") ?? "";
  const sha256 = (flag(args, "sha256") ?? "").toLowerCase();
  const registry = flag(args, "registry") ?? DEFAULT_REGISTRY;
  const timeoutSeconds = Number(flag(args, "timeout-seconds") ?? DEFAULT_TIMEOUT_SECONDS);
  const intervalSeconds = Number(flag(args, "interval-seconds") ?? DEFAULT_INTERVAL_SECONDS);
  const summary = flag(args, "summary");
  const log = deps.log ?? (line => console.log(line));
  if (pkg === "" || version === "" || !SHA256.test(sha256) || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0 || !Number.isFinite(intervalSeconds) || intervalSeconds <= 0) {
    console.error("usage: npm-cdn-wait.mjs --package <name> --version <ver> --sha256 <64-hex> [--timeout-seconds 720] [--interval-seconds 10] [--registry <https-url>] [--summary <file>]");
    return 2;
  }
  const result = await waitForNpmCdn({
    pkg,
    version,
    sha256,
    registry,
    timeoutMs: timeoutSeconds * 1000,
    intervalMs: intervalSeconds * 1000,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    log,
  });
  if (result.ready) {
    const line = `npm CDN installable: ${pkg}@${version} verified in ${result.elapsedSeconds}s (${result.attempts} probe${result.attempts === 1 ? "" : "s"}, ${result.bytes} bytes, sha256 ${sha256.slice(0, 12)}…)`;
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
