import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { parseArgs as parseInstallSmokeArgs, verifyDownloadedTarball } from "../scripts/install-smoke.mjs";
import { ALLOWED_NPM_METADATA_HOSTS, isAllowedGithubDownloadUrl, isAllowedNpmMetadataUrl, isAllowedTarballUrl, measureMetadataLag, probeNpmCdn, runCli, waitForNpmCdn } from "../scripts/npm-cdn-wait.mjs";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sha512Sri = (bytes: Buffer) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

describe("scripts/npm-cdn-wait.mjs", () => {
  test("isAllowedTarballUrl accepts only HTTPS URLs on the exact registry origin without credentials", () => {
    expect(isAllowedTarballUrl("https://registry.npmjs.org/toolroll/-/toolroll-0.9.160.tgz")).toBe(true);
    for (const bad of [
      "",
      "http://registry.npmjs.org/toolroll/-/toolroll-0.9.160.tgz",
      "https://evil.example/toolroll-0.9.160.tgz",
      "https://user:pass@registry.npmjs.org/toolroll/-/toolroll-0.9.160.tgz",
      "https://registry.npmjs.org.evil.example/toolroll.tgz",
    ]) {
      expect(isAllowedTarballUrl(bad), bad).toBe(false);
    }
  });

  test("polls until dist-tags.latest and tarball SHA-256 both match the published artifact", async () => {
    const tarballBytes = Buffer.from("synthetic-tarball-bytes-0.9.161");
    const expectedSha = sha256(tarballBytes);
    const expectedIntegrity = sha512Sri(tarballBytes);
    const tarballUrl = "https://registry.npmjs.org/toolroll/-/toolroll-0.9.161.tgz";
    let step = 0;
    const fetchImpl = async (url: string | URL) => {
      const target = String(url);
      if (target === "https://registry.npmjs.org/toolroll") {
        step += 1;
        if (step === 1) {
          // Stale CDN packument still pointing at previous version.
          return new Response(JSON.stringify({ "dist-tags": { latest: "0.9.160" }, versions: {} }), { status: 200 });
        }
        return new Response(JSON.stringify({
          "dist-tags": { latest: "0.9.161" },
          versions: { "0.9.161": { dist: { tarball: tarballUrl, integrity: expectedIntegrity } } },
        }), { status: 200 });
      }
      if (target === tarballUrl) {
        if (step === 2) return new Response("not found", { status: 404 });
        if (step === 3) return new Response(Buffer.from("wrong-bytes"), { status: 200 });
        return new Response(tarballBytes, { status: 200 });
      }
      throw new Error(`unexpected URL: ${target}`);
    };

    let clock = 1_000;
    const logs: string[] = [];
    const res = await waitForNpmCdn({
      pkg: "toolroll",
      version: "0.9.161",
      sha256: expectedSha,
      timeoutMs: 60_000,
      intervalMs: 10_000,
      fetchImpl: fetchImpl as typeof fetch,
      now: () => clock,
      sleep: async ms => { clock += ms; },
      log: line => logs.push(line),
    });

    expect(res).toEqual({
      ready: true,
      elapsedSeconds: 30,
      attempts: 4,
      bytes: tarballBytes.length,
      tarballUrl,
      integrity: expectedIntegrity,
    });
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain("dist-tags.latest is \"0.9.160\"");
    expect(logs[1]).toContain("tarball answered HTTP 404");
    expect(logs[2]).toContain("tarball sha256");
  });

  test("returns ready=false after timeout without throwing, and rejects untrusted tarball origins", async () => {
    const evilFetch = async () => new Response(JSON.stringify({
      "dist-tags": { latest: "0.9.161" },
      versions: { "0.9.161": { dist: { tarball: "https://evil.example/toolroll-0.9.161.tgz" } } },
    }), { status: 200 });
    const single = await probeNpmCdn({
      pkg: "toolroll",
      version: "0.9.161",
      sha256: "a".repeat(64),
      fetchImpl: evilFetch as typeof fetch,
    });
    expect(single).toMatchObject({ ready: false, why: expect.stringContaining("tarball URL rejected") });

    let clock = 0;
    const timedOut = await waitForNpmCdn({
      pkg: "toolroll",
      version: "0.9.161",
      sha256: "a".repeat(64),
      timeoutMs: 25_000,
      intervalMs: 10_000,
      fetchImpl: (async () => new Response("lagging", { status: 503 })) as typeof fetch,
      now: () => clock,
      sleep: async ms => { clock += ms; },
      log: () => {},
    });
    expect(timedOut).toMatchObject({ ready: false, elapsedSeconds: 25, attempts: 4, why: "packument answered HTTP 503" });
  });

  test("runCli fails closed (exit 1) on timeout and on tarball digest mismatch, and succeeds (exit 0) when verified", async () => {
    const goodBytes = Buffer.from("verified-tarball-0.9.161");
    const goodSha = sha256(goodBytes);
    const goodIntegrity = sha512Sri(goodBytes);
    const tarballUrl = "https://registry.npmjs.org/toolroll/-/toolroll-0.9.161.tgz";

    // 1. Timeout -> exit 1 with ::error:: (never fails open with 0).
    let clock = 0;
    const timeoutLogs: string[] = [];
    const timeoutCode = await runCli(
      ["--package", "toolroll", "--version", "0.9.161", "--sha256", goodSha, "--timeout-seconds", "10", "--interval-seconds", "5"],
      {
        fetchImpl: (async () => new Response("unavailable", { status: 503 })) as typeof fetch,
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        log: (line: string) => timeoutLogs.push(line),
      },
    );
    expect(timeoutCode).toBe(1);
    expect(timeoutLogs.some(line => line.startsWith("::error::"))).toBe(true);
    expect(timeoutLogs.some(line => line.startsWith("::warning::"))).toBe(false);

    // 2. Tarball digest mismatch -> exit 1 with ::error:: naming sha256 mismatch.
    clock = 0;
    const mismatchLogs: string[] = [];
    const mismatchFetch = async (url: string | URL) => {
      if (String(url) === "https://registry.npmjs.org/toolroll") {
        return new Response(JSON.stringify({
          "dist-tags": { latest: "0.9.161" },
          versions: { "0.9.161": { dist: { tarball: tarballUrl, integrity: goodIntegrity } } },
        }), { status: 200 });
      }
      return new Response(Buffer.from("corrupted-tarball"), { status: 200 });
    };
    const mismatchCode = await runCli(
      ["--package", "toolroll", "--version", "0.9.161", "--sha256", goodSha, "--timeout-seconds", "0", "--interval-seconds", "1"],
      {
        fetchImpl: mismatchFetch as typeof fetch,
        now: () => clock,
        sleep: async (ms: number) => { clock += ms; },
        log: (line: string) => mismatchLogs.push(line),
      },
    );
    expect(mismatchCode).toBe(1);
    expect(mismatchLogs.some(line => line.startsWith("::error::") && line.includes("tarball sha256"))).toBe(true);

    // 3. Verified tarball -> exit 0.
    const okFetch = async (url: string | URL) => {
      if (String(url) === "https://registry.npmjs.org/toolroll") {
        return new Response(JSON.stringify({
          "dist-tags": { latest: "0.9.161" },
          versions: { "0.9.161": { dist: { tarball: tarballUrl, integrity: goodIntegrity } } },
        }), { status: 200 });
      }
      return new Response(goodBytes, { status: 200 });
    };
    const okLogs: string[] = [];
    const okCode = await runCli(
      ["--package", "toolroll", "--version", "0.9.161", "--sha256", goodSha, "--timeout-seconds", "10", "--interval-seconds", "5"],
      {
        fetchImpl: okFetch as typeof fetch,
        now: () => 0,
        sleep: async () => {},
        log: (line: string) => okLogs.push(line),
      },
    );
    expect(okCode).toBe(0);
    expect(okLogs.some(line => line.includes("npm CDN installable: toolroll@0.9.161 verified"))).toBe(true);
  });

  test("isAllowedGithubDownloadUrl allows only HTTPS GitHub asset hosts without credentials", () => {
    for (const good of [
      "https://github.com/ap9000/toolroll/releases/download/v0.9.166/toolroll-0.9.166.tgz",
      "https://objects.githubusercontent.com/github-production-release-asset/foo",
      "https://release-assets.githubusercontent.com/foo",
      "https://github-releases.githubusercontent.com/foo",
    ]) {
      expect(isAllowedGithubDownloadUrl(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "http://github.com/ap9000/toolroll/releases/download/v0.9.166/toolroll-0.9.166.tgz",
      "https://user:pass@github.com/ap9000/toolroll/releases/download/v0.9.166/toolroll-0.9.166.tgz",
      "https://evil.example/toolroll-0.9.166.tgz",
      "https://github.com.evil.example/toolroll-0.9.166.tgz",
    ]) {
      expect(isAllowedGithubDownloadUrl(bad), bad).toBe(false);
    }
  });

  test("--allow-github-mirror accepts GitHub release bytes matching npm dist.integrity and writes verified --download output", async () => {
    const root = mkdtempSync(join(tmpdir(), "so-cdn-wait-gh-"));
    try {
      const version = "0.9.166";
      const goodBytes = Buffer.from("verified-release-tarball-0.9.166");
      const integrity = sha512Sri(goodBytes);
      const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;
      const ghUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.tgz`;
      const ghAssetUrl = `https://objects.githubusercontent.com/asset/toolroll-${version}.tgz`;
      const outPath = join(root, `toolroll-${version}.tgz`);

      const fetchImpl = (async (url: string | URL) => {
        const target = String(url);
        if (target === "https://registry.npmjs.org/toolroll") {
          return new Response(JSON.stringify({
            "dist-tags": { latest: version },
            versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
          }), { status: 200 });
        }
        if (target === npmTarballUrl) return new Response("CDN lag", { status: 404 });
        if (target === ghUrl) return new Response(null, { status: 302, headers: { location: ghAssetUrl } });
        if (target === ghAssetUrl) {
          return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
        }
        throw new Error(`unexpected URL: ${target}`);
      }) as typeof fetch;

      const logs: string[] = [];
      const code = await runCli(
        ["--package", "toolroll", "--version", version, "--allow-github-mirror", "--download", outPath, "--timeout-seconds", "10", "--interval-seconds", "5"],
        { fetchImpl, now: () => 0, sleep: async () => {}, log: (line: string) => logs.push(line) },
      );

      expect(code).toBe(0);
      expect(readFileSync(outPath)).toEqual(goodBytes);
      expect(logs.some(line => line.includes("via GitHub release mirror verified against npm integrity"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("--allow-github-mirror refuses mismatched/partial/unreachable GitHub bytes and falls back to npm, and refuses missing packument version or integrity", async () => {
    const version = "0.9.166";
    const goodBytes = Buffer.from("canonical-tarball-0.9.166");
    const integrity = sha512Sri(goodBytes);
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.tgz`;

    // 1. Version missing from packument or missing/downgraded integrity -> refuses without calling GitHub.
    for (const doc of [
      { "dist-tags": { latest: "0.9.165" }, versions: {} },
      { "dist-tags": { latest: version }, versions: { [version]: { dist: { tarball: npmTarballUrl } } } },
      { "dist-tags": { latest: version }, versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: "sha256-abc" } } } },
    ]) {
      const seen: string[] = [];
      const probe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        allowGithubMirror: true,
        fetchImpl: (async (url: string | URL) => {
          seen.push(String(url));
          return new Response(JSON.stringify(doc), { status: 200 });
        }) as typeof fetch,
      });
      expect(probe.ready).toBe(false);
      expect(seen.some(u => u.includes("github.com"))).toBe(false);
    }

    // 2. Attempt 1: GitHub mismatch -> refused; Attempt 2: GitHub unreachable -> refused; Attempt 3: GitHub partial (206 & truncated) -> refused; Attempt 5: npm catches up -> succeeds.
    let attempt = 0;
    let clock = 0;
    const logs: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target === "https://registry.npmjs.org/toolroll") {
        attempt += 1;
        return new Response(JSON.stringify({
          "dist-tags": { latest: version },
          versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
        }), { status: 200 });
      }
      if (target === npmTarballUrl) {
        if (attempt < 5) return new Response("CDN lag", { status: 404 });
        return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
      }
      if (target === ghUrl) {
        if (attempt === 1) return new Response(Buffer.from("wrong-github-bytes"), { status: 200 });
        if (attempt === 2) throw new TypeError("fetch failed");
        if (attempt === 3) return new Response(goodBytes.subarray(0, 8), { status: 206 });
        if (attempt === 4) {
          return new Response(goodBytes.subarray(0, 10), {
            status: 200,
            headers: { "content-length": String(goodBytes.length) },
          });
        }
      }
      throw new Error(`unexpected URL: ${target}`);
    }) as typeof fetch;

    const root = mkdtempSync(join(tmpdir(), "so-cdn-wait-fallback-"));
    try {
      const outPath = join(root, "toolroll.tgz");
      const res = await waitForNpmCdn({
        pkg: "toolroll",
        version,
        allowGithubMirror: true,
        downloadPath: outPath,
        timeoutMs: 60_000,
        intervalMs: 5_000,
        fetchImpl,
        now: () => clock,
        sleep: async ms => { clock += ms; },
        log: line => logs.push(line),
      });
      expect(res).toEqual({
        ready: true,
        elapsedSeconds: 20,
        attempts: 5,
        bytes: goodBytes.length,
        tarballUrl: npmTarballUrl,
        source: "npm",
        integrity,
      });
      expect(existsSync(outPath)).toBe(true);
      expect(readFileSync(outPath)).toEqual(goodBytes);
      expect(logs[0]).toContain("does not match npm dist.integrity");
      expect(logs[1]).toContain("fetch failed");
      expect(logs[2]).toContain("HTTP 206");
      expect(logs[3]).toContain("truncated");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("when npm metadata lacks dist.integrity, --allow-github-mirror never uses GitHub and retries npm on schedule (with and without --sha256)", async () => {
    const version = "0.9.166";
    const goodBytes = Buffer.from("npm-only-retry-tarball-0.9.166");
    const goodSha256 = sha256(goodBytes);
    const integrity = sha512Sri(goodBytes);
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.tgz`;

    // 1. With --sha256 (verify-install.yml mode): packument omits dist.integrity on attempts 1-2 (even when npm tarball
    //    serves 200 matching --sha256); never calls GitHub, keeps retrying npm on intervalMs, and succeeds only once
    //    attempt 3 serves strict sha512 dist.integrity matching the bytes.
    {
      let attempt = 0;
      let clock = 0;
      const sleeps: number[] = [];
      const seenUrls: string[] = [];
      const logs: string[] = [];
      const res = await waitForNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        timeoutMs: 30_000,
        intervalMs: 5_000,
        fetchImpl: (async (url: string | URL) => {
          const target = String(url);
          seenUrls.push(target);
          if (target === "https://registry.npmjs.org/toolroll") {
            attempt += 1;
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: {
                [version]: {
                  dist: {
                    tarball: npmTarballUrl,
                    ...(attempt >= 3 ? { integrity } : {}),
                  },
                },
              },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          if (target === ghUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
        now: () => clock,
        sleep: async ms => { sleeps.push(ms); clock += ms; },
        log: line => logs.push(line),
      });

      expect(res).toEqual({
        ready: true,
        elapsedSeconds: 10,
        attempts: 3,
        bytes: goodBytes.length,
        tarballUrl: npmTarballUrl,
        source: "npm",
        integrity,
      });
      expect(sleeps).toEqual([5_000, 5_000]);
      expect(seenUrls.some(u => u.includes("github.com"))).toBe(false);
      expect(logs[0]).toContain("missing valid sha512 dist.integrity");
    }

    // 2. Without --sha256: packument omits dist.integrity on attempts 1-2, recovers on attempt 3 with npm serving 200;
    //    never calls GitHub, keeps retrying npm on schedule.
    {
      let attempt = 0;
      let clock = 0;
      const sleeps: number[] = [];
      const seenUrls: string[] = [];
      const res = await waitForNpmCdn({
        pkg: "toolroll",
        version,
        allowGithubMirror: true,
        timeoutMs: 30_000,
        intervalMs: 5_000,
        fetchImpl: (async (url: string | URL) => {
          const target = String(url);
          seenUrls.push(target);
          if (target === "https://registry.npmjs.org/toolroll") {
            attempt += 1;
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: {
                [version]: {
                  dist: {
                    tarball: npmTarballUrl,
                    ...(attempt >= 3 ? { integrity } : {}),
                  },
                },
              },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
        now: () => clock,
        sleep: async ms => { sleeps.push(ms); clock += ms; },
        log: () => {},
      });

      expect(res).toEqual({
        ready: true,
        elapsedSeconds: 10,
        attempts: 3,
        bytes: goodBytes.length,
        tarballUrl: npmTarballUrl,
        source: "npm",
        integrity,
      });
      expect(sleeps).toEqual([5_000, 5_000]);
      expect(seenUrls.some(u => u.includes("github.com"))).toBe(false);
    }

    // 3. Downgraded non-sha512 integrity with --sha256: never uses GitHub and refuses until valid sha512 appears.
    {
      let clock = 0;
      const seenUrls: string[] = [];
      const res = await waitForNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        timeoutMs: 10_000,
        intervalMs: 5_000,
        fetchImpl: (async (url: string | URL) => {
          const target = String(url);
          seenUrls.push(target);
          return new Response(JSON.stringify({
            "dist-tags": { latest: version },
            versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: "sha256-downgraded" } } },
          }), { status: 200 });
        }) as typeof fetch,
        now: () => clock,
        sleep: async ms => { clock += ms; },
        log: () => {},
      });

      expect(res).toMatchObject({
        ready: false,
        elapsedSeconds: 10,
        attempts: 3,
        why: expect.stringContaining("missing valid sha512 dist.integrity"),
      });
      expect(seenUrls.some(u => u.includes("github.com"))).toBe(false);
    }
  });

  test("verify-install.yml gate entry point: npm-cdn-wait --output + --download hands off verified mirror bytes to install-smoke --verified-tarball and refuses tampered or local-artifact copies", async () => {
    const root = mkdtempSync(join(tmpdir(), "so-verify-install-gate-"));
    try {
      const version = "0.9.166";
      // Create a minimal real gzipped tarball holding the three paths install-smoke.mjs checks.
      const stagePkg = join(root, "pkg-src", "package");
      mkdirSync(join(stagePkg, "dist"), { recursive: true });
      writeFileSync(join(stagePkg, "package.json"), JSON.stringify({ name: "toolroll", version }));
      writeFileSync(join(stagePkg, "dist", "bin.js"), "#!/usr/bin/env node\n");
      writeFileSync(join(stagePkg, "dist", "cli.js"), "console.log('ok');\n");
      const artifactPath = join(root, "package", `toolroll-${version}.tgz`);
      mkdirSync(join(root, "package"), { recursive: true });
      execFileSync("tar", ["-czf", artifactPath, "-C", join(root, "pkg-src"), "package"]);
      const artifactBytes = readFileSync(artifactPath);
      const artifactSha256 = sha256(artifactBytes);
      const integrity = sha512Sri(artifactBytes);

      const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;
      const ghUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.tgz`;
      const ghAssetUrl = `https://objects.githubusercontent.com/asset/toolroll-${version}.tgz`;

      // 1. npm CDN returns 404 while packument has strict sha512 dist.integrity -> GitHub mirror verifies against BOTH
      //    npm dist.integrity and Publish artifact SHA-256, writes verified tarball + `source=github` to --output.
      const verifiedPath = join(root, "verified", `toolroll-${version}.tgz`);
      const ghOutput = join(root, "github-output-gh.txt");
      const ghCode = await runCli(
        [
          "--package", "toolroll",
          "--version", version,
          "--sha256", artifactSha256,
          "--allow-github-mirror",
          "--download", verifiedPath,
          "--output", ghOutput,
          "--timeout-seconds", "10",
          "--interval-seconds", "5",
        ],
        {
          fetchImpl: (async (url: string | URL) => {
            const target = String(url);
            if (target === "https://registry.npmjs.org/toolroll") {
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
              }), { status: 200 });
            }
            if (target === npmTarballUrl) return new Response("CDN lag", { status: 404 });
            if (target === ghUrl) return new Response(null, { status: 302, headers: { location: ghAssetUrl } });
            if (target === ghAssetUrl) {
              return new Response(artifactBytes, { status: 200, headers: { "content-length": String(artifactBytes.length) } });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => 0,
          sleep: async () => {},
          log: () => {},
        },
      );
      expect(ghCode).toBe(0);
      expect(readFileSync(ghOutput, "utf8")).toBe(`source=github\nintegrity=${integrity}\n`);
      expect(readFileSync(verifiedPath)).toEqual(artifactBytes);

      // The next step (scripts/install-smoke.mjs) parses --verified-tarball and verifies it is a distinct file with matching SHA-256.
      const parsed = parseInstallSmokeArgs(["--tarball", artifactPath, "--verified-tarball", verifiedPath]);
      expect(parsed.tarball).toBe(artifactPath);
      expect(parsed.verifiedTarball).toBe(verifiedPath);
      expect(parsed.published).toBeNull();
      expect(verifyDownloadedTarball({ tarball: artifactPath, verifiedTarball: verifiedPath })).toMatchObject({
        ok: true,
        sha256: artifactSha256,
      });

      // 2. When GitHub mirror bytes mismatch npm dist.integrity, npm-cdn-wait refuses GitHub, writes nothing,
      //    keeps polling npm, and once npm serves the tarball writes `source=npm`.
      const npmVerifiedPath = join(root, "verified-npm", `toolroll-${version}.tgz`);
      const npmOutput = join(root, "github-output-npm.txt");
      let attempt = 0;
      let clock = 0;
      const npmCode = await runCli(
        [
          "--package", "toolroll",
          "--version", version,
          "--sha256", artifactSha256,
          "--allow-github-mirror",
          "--download", npmVerifiedPath,
          "--output", npmOutput,
          "--timeout-seconds", "15",
          "--interval-seconds", "5",
        ],
        {
          fetchImpl: (async (url: string | URL) => {
            const target = String(url);
            if (target === "https://registry.npmjs.org/toolroll") {
              attempt += 1;
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
              }), { status: 200 });
            }
            if (target === npmTarballUrl) {
              if (attempt === 1) return new Response("CDN lag", { status: 404 });
              return new Response(artifactBytes, { status: 200, headers: { "content-length": String(artifactBytes.length) } });
            }
            if (target === ghUrl) {
              return new Response(Buffer.from("tampered-github-mirror-bytes"), { status: 200 });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => clock,
          sleep: async (ms: number) => {
            expect(existsSync(npmVerifiedPath)).toBe(false);
            expect(existsSync(npmOutput)).toBe(false);
            clock += ms;
          },
          log: () => {},
        },
      );
      expect(npmCode).toBe(0);
      expect(attempt).toBe(2);
      expect(readFileSync(npmOutput, "utf8")).toBe(`source=npm\nintegrity=${integrity}\n`);
      expect(readFileSync(npmVerifiedPath)).toEqual(artifactBytes);

      // 3. Real scripts/install-smoke.mjs CLI refuses invalid flag combos (exit 2), same-file local artifact (exit 1),
      //    and tampered --verified-tarball bytes (exit 1) BEFORE npm install ever runs.
      const missingTarball = spawnSync(process.execPath, ["scripts/install-smoke.mjs", "--verified-tarball", verifiedPath], { encoding: "utf8" });
      expect(missingTarball.status).toBe(2);
      expect(missingTarball.stderr).toContain("--verified-tarball requires --tarball");

      const bothFlags = spawnSync(
        process.execPath,
        ["scripts/install-smoke.mjs", "--tarball", artifactPath, "--published", `toolroll@${version}`, "--verified-tarball", verifiedPath],
        { encoding: "utf8" },
      );
      expect(bothFlags.status).toBe(2);
      expect(bothFlags.stderr).toContain("cannot be used together");

      const sameFile = spawnSync(
        process.execPath,
        ["scripts/install-smoke.mjs", "--tarball", artifactPath, "--verified-tarball", artifactPath],
        { encoding: "utf8" },
      );
      expect(sameFile.status).toBe(1);
      expect(sameFile.stdout).toContain("FAIL  verified tarball is a separate downloaded file");
      expect(sameFile.stdout).not.toContain("npm i -g");

      const tamperedPath = join(root, "verified", "tampered.tgz");
      writeFileSync(tamperedPath, Buffer.concat([artifactBytes, Buffer.from("tamper")]));
      const tamperedRun = spawnSync(
        process.execPath,
        ["scripts/install-smoke.mjs", "--tarball", artifactPath, "--verified-tarball", tamperedPath],
        { encoding: "utf8" },
      );
      expect(tamperedRun.status).toBe(1);
      expect(tamperedRun.stdout).toContain("FAIL  verified tarball matches the assembled package digest");
      expect(tamperedRun.stdout).not.toContain("npm i -g");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("rm-163: fresh exact-version metadata read accepted (0.9.167 fixture), wrong host refused, integrity mismatch refused, and fresh unavailable falls back to CDN packument", async () => {
    const version = "0.9.167";
    const goodBytes = Buffer.from("verified-release-tarball-0.9.167");
    const goodSha256 = sha256(goodBytes);
    const integrity = sha512Sri(goodBytes);
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.tgz`;
    const attestUrl = `https://registry.npmjs.org/-/npm/v1/attestations/toolroll@${version}`;

    // 1. Exact npm metadata host allowlist check.
    expect([...ALLOWED_NPM_METADATA_HOSTS]).toEqual(["registry.npmjs.org"]);
    expect(isAllowedNpmMetadataUrl(`https://registry.npmjs.org/toolroll/${version}?_=bust`)).toBe(true);
    for (const bad of [
      "",
      `http://registry.npmjs.org/toolroll/${version}`,
      `https://registry.npmjs.org:8443/toolroll/${version}`,
      `https://user:pass@registry.npmjs.org/toolroll/${version}`,
      `https://registry.npmjs.org.evil.example/toolroll/${version}`,
      `https://evil.example/toolroll/${version}`,
      "https://replicate.npmjs.com/toolroll",
    ]) {
      expect(isAllowedNpmMetadataUrl(bad), bad).toBe(false);
    }

    const root = mkdtempSync(join(tmpdir(), "so-fresh-meta-gate-"));
    try {
      // 2. Fresh read accepted while CDN packument is still stale (0.9.166) and npm tarball is 404 -> uses verified GitHub mirror.
      const ghDownloadPath = join(root, "gh", `toolroll-${version}.tgz`);
      const ghOutputPath = join(root, "gh-out.txt");
      const seenFresh: { url: string; headers: Headers; init: RequestInit | undefined }[] = [];
      const ghLogs: string[] = [];
      const ghCode = await runCli(
        [
          "--package", "toolroll",
          "--version", version,
          "--sha256", goodSha256,
          "--allow-github-mirror",
          "--download", ghDownloadPath,
          "--output", ghOutputPath,
          "--timeout-seconds", "10",
          "--interval-seconds", "5",
        ],
        {
          cacheBust: () => "bust-gh",
          fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            const target = String(input);
            seenFresh.push({ url: target, headers: new Headers(init?.headers), init });
            if (target === `https://registry.npmjs.org/toolroll/${version}?_=bust-gh`) {
              return new Response(JSON.stringify({
                name: "toolroll",
                version,
                dist: { tarball: npmTarballUrl, integrity, attestations: { url: attestUrl } },
              }), { status: 200 });
            }
            if (target === "https://registry.npmjs.org/toolroll") {
              return new Response(JSON.stringify({ "dist-tags": { latest: "0.9.166" }, versions: {} }), { status: 200 });
            }
            if (target === npmTarballUrl) return new Response("CDN tarball lag", { status: 404 });
            if (target === ghUrl) {
              return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => 0,
          sleep: async () => {},
          log: (line: string) => ghLogs.push(line),
        },
      );
      expect(ghCode).toBe(0);
      expect(readFileSync(ghOutputPath, "utf8")).toBe(`source=github\nintegrity=${integrity}\n`);
      expect(readFileSync(ghDownloadPath)).toEqual(goodBytes);
      expect(seenFresh[0]!.url).toBe(`https://registry.npmjs.org/toolroll/${version}?_=bust-gh`);
      expect(seenFresh[0]!.headers.get("cache-control")).toBe("no-cache");
      expect(seenFresh[0]!.headers.get("pragma")).toBe("no-cache");
      expect(seenFresh[0]!.headers.get("accept")).toBe("application/json");
      expect(seenFresh[0]!.init?.redirect).toBe("error");
      expect(seenFresh.some(s => s.url === "https://registry.npmjs.org/toolroll")).toBe(false);
      expect(ghLogs.some(line => line.includes("fresh metadata"))).toBe(true);

      // 3. Fresh read + npm tarball 200 while CDN packument is stale -> writes verified tarball + `source=npm-fresh`.
      const npmFreshPath = join(root, "npm-fresh", `toolroll-${version}.tgz`);
      const npmFreshOut = join(root, "npm-fresh-out.txt");
      const npmFreshCode = await runCli(
        [
          "--package", "toolroll",
          "--version", version,
          "--sha256", goodSha256,
          "--allow-github-mirror",
          "--download", npmFreshPath,
          "--output", npmFreshOut,
          "--timeout-seconds", "10",
          "--interval-seconds", "5",
        ],
        {
          cacheBust: () => "bust-npm",
          fetchImpl: (async (input: string | URL | Request) => {
            const target = String(input);
            if (target === `https://registry.npmjs.org/toolroll/${version}?_=bust-npm`) {
              return new Response(JSON.stringify({
                name: "toolroll",
                version,
                dist: { tarball: npmTarballUrl, integrity },
              }), { status: 200 });
            }
            if (target === npmTarballUrl) {
              return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => 0,
          sleep: async () => {},
          log: () => {},
        },
      );
      expect(npmFreshCode).toBe(0);
      expect(readFileSync(npmFreshOut, "utf8")).toBe(`source=npm-fresh\nintegrity=${integrity}\n`);
      expect(readFileSync(npmFreshPath)).toEqual(goodBytes);

      // 4. Wrong host refused (registry option, untrusted redirect, untrusted response.url, untrusted dist.tarball) without calling GitHub or falling back.
      for (const badRegistry of ["https://evil.example", "http://registry.npmjs.org", "https://replicate.npmjs.com"]) {
        let called = false;
        const probe = await probeNpmCdn({
          pkg: "toolroll",
          version,
          sha256: goodSha256,
          registry: badRegistry,
          allowGithubMirror: true,
          fetchImpl: (async () => { called = true; return new Response("{}", { status: 200 }); }) as typeof fetch,
        });
        expect(probe.ready, badRegistry).toBe(false);
        expect(probe.why, badRegistry).toContain("metadata URL rejected");
        expect(called, badRegistry).toBe(false);
      }

      {
        const urls: string[] = [];
        const probe = await probeNpmCdn({
          pkg: "toolroll",
          version,
          sha256: goodSha256,
          allowGithubMirror: true,
          cacheBust: () => "bad-redir",
          fetchImpl: (async (input: string | URL | Request) => {
            urls.push(String(input));
            return new Response(null, { status: 302, headers: { location: "https://evil.example/toolroll/0.9.167" } });
          }) as typeof fetch,
        });
        expect(probe.ready).toBe(false);
        expect(probe.why).toContain("untrusted host");
        expect(urls).toEqual([`https://registry.npmjs.org/toolroll/${version}?_=bad-redir`]);
      }

      // 5. Integrity mismatch against fresh npm dist.integrity refused (both npm tarball and GitHub mirror), nothing written.
      const mismatchPath = join(root, "mismatch", `toolroll-${version}.tgz`);
      const mismatchProbe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        allowGithubMirror: true,
        downloadPath: mismatchPath,
        cacheBust: () => "mismatch",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=mismatch`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) return new Response("lag", { status: 404 });
          if (target === ghUrl) return new Response(Buffer.from("tampered-gh"), { status: 200 });
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
      });
      expect(mismatchProbe.ready).toBe(false);
      expect(mismatchProbe.why).toContain("does not match npm dist.integrity");
      expect(existsSync(mismatchPath)).toBe(false);

      // 6. Fresh endpoint unavailable (503 / network error / 404) -> falls back to normal CDN packument path.
      for (const freshErr of [
        () => Promise.reject(new TypeError("ECONNRESET")),
        () => Promise.resolve(new Response("Service Unavailable", { status: 503 })),
        () => Promise.resolve(new Response("Not Found", { status: 404 })),
      ]) {
        const seen: string[] = [];
        const fallbackProbe = await probeNpmCdn({
          pkg: "toolroll",
          version,
          sha256: goodSha256,
          allowGithubMirror: true,
          cacheBust: () => "fb",
          fetchImpl: (async (input: string | URL | Request) => {
            const target = String(input);
            seen.push(target);
            if (target === `https://registry.npmjs.org/toolroll/${version}?_=fb`) return freshErr();
            if (target === "https://registry.npmjs.org/toolroll") {
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
              }), { status: 200 });
            }
            if (target === npmTarballUrl) {
              return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
        });
        expect(fallbackProbe).toEqual({
          ready: true,
          tarballUrl: npmTarballUrl,
          bytes: goodBytes.length,
          source: "npm",
          integrity,
        });
        expect(seen).toEqual([
          `https://registry.npmjs.org/toolroll/${version}?_=fb`,
          "https://registry.npmjs.org/toolroll",
          npmTarballUrl,
        ]);
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("rm-163: --measure prints when fresh metadata first lists 0.9.167 vs CDN packument, refuses wrong hosts and integrity disagreements", async () => {
    const version = "0.9.167";
    const goodBytes = Buffer.from("published-0.9.167-fixture");
    const integrity = sha512Sri(goodBytes);
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;

    // 1. Offline 0.9.167 lag scenario: fresh lists at 0s (attempt 1), CDN packument lags at 0.9.166 until 30s (attempt 4).
    {
      let clock = 1_000_000;
      let cdnCalls = 0;
      let freshCalls = 0;
      const logs: string[] = [];
      const code = await runCli(
        ["--measure", "--package", "toolroll", "--version", version, "--timeout-seconds", "120", "--interval-seconds", "10"],
        {
          cacheBust: () => `b-${freshCalls + 1}`,
          fetchImpl: (async (input: string | URL | Request) => {
            const target = String(input);
            if (target.startsWith(`https://registry.npmjs.org/toolroll/${version}?_=`)) {
              freshCalls += 1;
              return new Response(JSON.stringify({
                name: "toolroll",
                version,
                dist: { tarball: npmTarballUrl, integrity },
              }), { status: 200 });
            }
            if (target === "https://registry.npmjs.org/toolroll") {
              cdnCalls += 1;
              if (cdnCalls < 4) {
                return new Response(JSON.stringify({
                  "dist-tags": { latest: "0.9.166" },
                  versions: { "0.9.166": { dist: { tarball: "https://registry.npmjs.org/toolroll/-/toolroll-0.9.166.tgz", integrity } } },
                }), { status: 200 });
              }
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
              }), { status: 200 });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => clock,
          sleep: async (ms: number) => { clock += ms; },
          log: (line: string) => logs.push(line),
        },
      );
      expect(code).toBe(0);
      expect(freshCalls).toBe(1);
      expect(cdnCalls).toBe(4);
      expect(logs.some(line => line.includes("fresh listed toolroll@0.9.167"))).toBe(true);
      expect(logs.some(line => line.includes("CDN packument listed toolroll@0.9.167"))).toBe(true);
      expect(logs.at(-1)).toContain("fresh listed at 0s (attempt 1), CDN listed at 30s (attempt 4), fresh lead 30s");
    }

    // 2. Already-published 0.9.167 offline fixture with --json: both list on attempt 1 (lead 0s).
    {
      const logs: string[] = [];
      const code = await runCli(
        ["--measure", "--json", "--package", "toolroll", "--version", version, "--timeout-seconds", "10", "--interval-seconds", "5"],
        {
          cacheBust: () => "json-1",
          fetchImpl: (async (input: string | URL | Request) => {
            const target = String(input);
            if (target === `https://registry.npmjs.org/toolroll/${version}?_=json-1`) {
              return new Response(JSON.stringify({
                name: "toolroll",
                version,
                dist: { tarball: npmTarballUrl, integrity },
              }), { status: 200 });
            }
            if (target === "https://registry.npmjs.org/toolroll") {
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity } } },
              }), { status: 200 });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => 5_000,
          sleep: async () => {},
          log: (line: string) => logs.push(line),
        },
      );
      expect(code).toBe(0);
      expect(logs).toHaveLength(1);
      const parsed = JSON.parse(logs[0]!);
      expect(parsed).toMatchObject({
        ok: true,
        pkg: "toolroll",
        version,
        leadSeconds: 0,
        fresh: { listed: true, elapsedSeconds: 0, attempts: 1, integrity },
        cdn: { listed: true, elapsedSeconds: 0, attempts: 1, integrity },
      });
    }

    // 3. Wrong host refused without ever calling fetch.
    {
      let called = false;
      const res = await measureMetadataLag({
        pkg: "toolroll",
        version,
        registry: "https://evil.example",
        timeoutMs: 0,
        intervalMs: 1_000,
        fetchImpl: (async () => { called = true; return new Response("{}", { status: 200 }); }) as typeof fetch,
        log: () => {},
      });
      expect(res.ok).toBe(false);
      expect(res.why).toContain("metadata URL rejected");
      expect(called).toBe(false);
    }

    // 4. Integrity disagreement between fresh and CDN fails closed.
    {
      const otherIntegrity = sha512Sri(Buffer.from("different-tarball-bytes"));
      const res = await measureMetadataLag({
        pkg: "toolroll",
        version,
        timeoutMs: 0,
        intervalMs: 1_000,
        cacheBust: () => "disagree",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=disagree`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity },
            }), { status: 200 });
          }
          if (target === "https://registry.npmjs.org/toolroll") {
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: otherIntegrity } } },
            }), { status: 200 });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
        now: () => 0,
        sleep: async () => {},
        log: () => {},
      });
      expect(res.ok).toBe(false);
      expect(res.why).toContain("disagree on dist.integrity");
    }
  });

  test("P1: release gate requires strict sha512 dist.integrity even when Publish --sha256 matches, tries normal registry when fresh lacks integrity, and compares bytes against sha512", async () => {
    const version = "0.9.167";
    const goodBytes = Buffer.from("verified-release-tarball-p1-0.9.167");
    const goodSha256 = sha256(goodBytes);
    const goodIntegrity = sha512Sri(goodBytes);
    const wrongIntegrity = sha512Sri(Buffer.from("different-bytes-for-sha512-mismatch"));
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;

    // 1. Fresh metadata omits or empties dist.integrity AND normal packument also omits it -> NOT ready even though --sha256 matches and npm tarball serves 200.
    for (const missingIntegrity of [undefined, ""]) {
      const seen: string[] = [];
      const probe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        cacheBust: () => "p1-missing",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          seen.push(target);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=p1-missing`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, ...(missingIntegrity !== undefined ? { integrity: missingIntegrity } : {}) },
            }), { status: 200 });
          }
          if (target === "https://registry.npmjs.org/toolroll") {
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: {
                [version]: {
                  dist: { tarball: npmTarballUrl, ...(missingIntegrity !== undefined ? { integrity: missingIntegrity } : {}) },
                },
              },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
      });
      expect(probe.ready, `missing=${String(missingIntegrity)}`).toBe(false);
      expect(probe.why, `missing=${String(missingIntegrity)}`).toContain("missing valid sha512 dist.integrity");
      // Must try normal registry read after fresh lacked integrity, and must NOT download tarball without integrity.
      expect(seen, `missing=${String(missingIntegrity)}`).toEqual([
        `https://registry.npmjs.org/toolroll/${version}?_=p1-missing`,
        "https://registry.npmjs.org/toolroll",
      ]);
    }

    // 2. Fresh metadata lacks dist.integrity, while normal packument has strict sha512 -> falls back to normal registry and succeeds with source="npm" and integrity.
    {
      const seen: string[] = [];
      const probe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        cacheBust: () => "p1-fallback",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          seen.push(target);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=p1-fallback`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl },
            }), { status: 200 });
          }
          if (target === "https://registry.npmjs.org/toolroll") {
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: goodIntegrity } } },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
      });
      expect(probe).toEqual({
        ready: true,
        tarballUrl: npmTarballUrl,
        bytes: goodBytes.length,
        source: "npm",
        integrity: goodIntegrity,
      });
      expect(seen).toEqual([
        `https://registry.npmjs.org/toolroll/${version}?_=p1-fallback`,
        "https://registry.npmjs.org/toolroll",
        npmTarballUrl,
      ]);
    }

    // 3. Even when --sha256 matches the bytes, a mismatching npm sha512 dist.integrity is ALWAYS refused.
    {
      const probe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        cacheBust: () => "p1-sha512-mismatch",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=p1-sha512-mismatch`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity: wrongIntegrity },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL: ${target}`);
        }) as typeof fetch,
      });
      expect(probe.ready).toBe(false);
      expect(probe.why).toContain("sha512 integrity does not match npm dist.integrity");
    }

    // 4. install-smoke.mjs --integrity refuses wrong sha512 even when --tarball SHA-256 matches.
    const root = mkdtempSync(join(tmpdir(), "so-p1-smoke-integrity-"));
    try {
      const a = join(root, "pkg.tgz");
      const b = join(root, "verified.tgz");
      writeFileSync(a, goodBytes);
      writeFileSync(b, goodBytes);
      expect(verifyDownloadedTarball({ tarball: a, verifiedTarball: b, integrity: goodIntegrity })).toMatchObject({ ok: true });
      expect(verifyDownloadedTarball({ tarball: a, verifiedTarball: b, integrity: wrongIntegrity })).toMatchObject({
        ok: false,
        check: expect.stringContaining("sha512"),
      });
      expect(verifyDownloadedTarball({ tarball: a, verifiedTarball: b, integrity: "sha256-not-allowed" })).toMatchObject({
        ok: false,
        check: expect.stringContaining("sha512"),
      });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("P2 proxy: release gate fresh metadata, normal packument, and GitHub mirror downloads ignore NODE_USE_ENV_PROXY / HTTP(S)_PROXY", async () => {
    const proxyHits: string[] = [];
    let targetHits = 0;
    const proxy = http.createServer((req, res) => {
      proxyHits.push(`REQ ${req.url ?? ""}`);
      res.writeHead(502);
      res.end();
    });
    proxy.on("connect", (req, socket) => {
      proxyHits.push(`CONNECT ${req.url ?? ""}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    const target = net.createServer(socket => {
      targetHits += 1;
      socket.destroy();
    });
    const home = mkdtempSync(join(tmpdir(), "so-proxy-test-gate-"));
    try {
      await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
      await new Promise<void>(done => target.listen(0, "127.0.0.1", done));
      const proxyPort = (proxy.address() as net.AddressInfo).port;
      const targetPort = (target.address() as net.AddressInfo).port;
      const gateModUrl = pathToFileURL(resolve("scripts/npm-cdn-wait.mjs")).href;
      const integrity = sha512Sri(Buffer.from("proxy-gate-test"));

      const script = [
        `import { probeNpmCdn } from ${JSON.stringify(gateModUrl)};`,
        `const targetBase = "https://127.0.0.1:${targetPort}";`,
        // Control: plain fetch proves NODE_USE_ENV_PROXY + HTTPS_PROXY is active.
        `try { await fetch(targetBase + "/control", { signal: AbortSignal.timeout(2000) }); } catch {}`,
        `const rewriteToTarget = (input, init) => {`,
        `  const rewritten = String(input).replace(/^https:\\/\\/(?:registry\\.npmjs\\.org|github\\.com)/, targetBase);`,
        `  return fetch(rewritten, init);`,
        `};`,
        // 1. Fresh metadata + normal packument fallback (2 direct target connections).
        `await probeNpmCdn({ pkg: "toolroll", version: "0.9.167", allowGithubMirror: true, fetchImpl: rewriteToTarget, cacheBust: () => "g-1" });`,
        // 2. GitHub mirror download after mocked fresh metadata + npm 404 (1 direct target connection).
        `await probeNpmCdn({`,
        `  pkg: "toolroll", version: "0.9.167", allowGithubMirror: true, cacheBust: () => "g-2",`,
        `  fetchImpl: (input, init) => {`,
        `    const u = String(input);`,
        `    if (u === "https://registry.npmjs.org/toolroll/0.9.167?_=g-2") {`,
        `      return Promise.resolve(new Response(JSON.stringify({ name: "toolroll", version: "0.9.167", dist: { tarball: "https://registry.npmjs.org/toolroll/-/toolroll-0.9.167.tgz", integrity: ${JSON.stringify(integrity)} } }), { status: 200 }));`,
        `    }`,
        `    if (u === "https://registry.npmjs.org/toolroll/-/toolroll-0.9.167.tgz") return Promise.resolve(new Response("lag", { status: 404 }));`,
        `    return rewriteToTarget(input, init);`,
        `  },`,
        `});`,
      ].join("\n");

      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: resolve("."),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: home,
          NODE_USE_ENV_PROXY: "1",
          HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
          HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
          http_proxy: `http://127.0.0.1:${proxyPort}`,
          https_proxy: `http://127.0.0.1:${proxyPort}`,
          ALL_PROXY: `http://127.0.0.1:${proxyPort}`,
          all_proxy: `http://127.0.0.1:${proxyPort}`,
          NO_PROXY: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      const code = await new Promise<number | null>(done => child.once("exit", done));
      expect(code, stderr).toBe(0);
      // Only the 1 control fetch hit the proxy; ZERO release-gate requests hit the proxy.
      expect(proxyHits).toEqual([`CONNECT 127.0.0.1:${targetPort}`]);
      // Fresh metadata (1) + normal packument (1) + GitHub mirror (1) = 3 direct connections.
      expect(targetHits).toBe(3);
    } finally {
      proxy.close();
      target.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P2 disagreement fallback: fresh metadata naming wrong package/version or lacking integrity falls back to normal registry packument in release gate", async () => {
    const version = "0.9.167";
    const goodBytes = Buffer.from("verified-release-tarball-p2-disagree");
    const goodSha256 = sha256(goodBytes);
    const goodIntegrity = sha512Sri(goodBytes);
    const npmTarballUrl = `https://registry.npmjs.org/toolroll/-/toolroll-${version}.tgz`;

    const freshCases: { label: string; body: Record<string, unknown> }[] = [
      { label: "wrong package name", body: { name: "other-pkg", version, dist: { tarball: npmTarballUrl, integrity: goodIntegrity } } },
      { label: "wrong version", body: { name: "toolroll", version: "0.9.166", dist: { tarball: npmTarballUrl, integrity: goodIntegrity } } },
      { label: "missing tarball", body: { name: "toolroll", version, dist: { integrity: goodIntegrity } } },
      { label: "missing integrity", body: { name: "toolroll", version, dist: { tarball: npmTarballUrl } } },
      { label: "empty integrity", body: { name: "toolroll", version, dist: { tarball: npmTarballUrl, integrity: "" } } },
      { label: "downgraded sha256 integrity", body: { name: "toolroll", version, dist: { tarball: npmTarballUrl, integrity: "sha256-downgraded" } } },
    ];

    for (const one of freshCases) {
      const seen: string[] = [];
      const probe = await probeNpmCdn({
        pkg: "toolroll",
        version,
        sha256: goodSha256,
        allowGithubMirror: true,
        cacheBust: () => "gate-disagree",
        fetchImpl: (async (input: string | URL | Request) => {
          const target = String(input);
          seen.push(target);
          if (target === `https://registry.npmjs.org/toolroll/${version}?_=gate-disagree`) {
            return new Response(JSON.stringify(one.body), { status: 200 });
          }
          if (target === "https://registry.npmjs.org/toolroll") {
            return new Response(JSON.stringify({
              "dist-tags": { latest: version },
              versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: goodIntegrity } } },
            }), { status: 200 });
          }
          if (target === npmTarballUrl) {
            return new Response(goodBytes, { status: 200, headers: { "content-length": String(goodBytes.length) } });
          }
          throw new Error(`unexpected URL (${one.label}): ${target}`);
        }) as typeof fetch,
      });

      expect(probe, one.label).toEqual({
        ready: true,
        tarballUrl: npmTarballUrl,
        bytes: goodBytes.length,
        source: "npm",
        integrity: goodIntegrity,
      });
      expect(seen, one.label).toEqual([
        `https://registry.npmjs.org/toolroll/${version}?_=gate-disagree`,
        "https://registry.npmjs.org/toolroll",
        npmTarballUrl,
      ]);
    }
  });
});
