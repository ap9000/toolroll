import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import {
  ALLOWED_NPM_METADATA_HOSTS,
  TarballUnavailableError,
  fetchNpmReleaseMetadata,
  fetchStrictTarball,
  githubReleaseTarballUrl,
  isAllowedGithubDownloadUrl,
  isAllowedNpmMetadataUrl,
  isAllowedNpmTarballUrl,
  isStrictSha512Integrity,
  resolveReleaseWithIntegrity,
  resolveVerifiedTarball,
  sha512MatchesIntegrity,
} from "./release-tarball.js";
import { directNodeHttpsFetch } from "./npm-release-shared.mjs";
import { REGISTRY } from "./releases.js";
import { machineSystem, startRuntimeRollback, UPDATE_STEPS, type UpdateSystem } from "./toolroll-update.js";
import { TARBALL, fixture, provenance, sha512 } from "../test/toolroll-update-kit.js";

const sriOf = (bytes: Uint8Array) => `sha512-${sha512(bytes).toString("base64")}`;
const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function machineOverrides(machine: UpdateSystem): Partial<UpdateSystem> {
  return {
    release: machine.release,
    download: machine.download,
    ...(machine.downloadGithub ? { downloadGithub: machine.downloadGithub } : {}),
    attestations: machine.attestations,
    install: machine.install,
    ...(machine.npmTarballWaitMs !== undefined ? { npmTarballWaitMs: machine.npmTarballWaitMs } : {}),
    ...(machine.npmTarballPollMs !== undefined ? { npmTarballPollMs: machine.npmTarballPollMs } : {}),
  };
}

function scriptedDualNpm(options: {
  integrity?: string;
  includeRegistryDep?: boolean;
  onLocalTarball?: (bytes: Uint8Array, spec: string) => void;
} = {}) {
  const calls: { args: string[]; spec: Record<string, string> }[] = [];
  const exec = (_command: string, args: string[], opts: { cwd?: string } = {}) => {
    const cwd = opts.cwd!;
    const spec = (JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { dependencies: Record<string, string> }).dependencies;
    calls.push({ args, spec });
    if (args[0] === "install") {
      const dist = join(cwd, "node_modules", "toolroll", "dist");
      mkdirSync(dist, { recursive: true });
      writeFileSync(join(dist, "bin.js"), "// 0.7.0");
      writeFileSync(join(dist, "capabilities.json"), JSON.stringify({ v: 1, adoptRunHost: true, custodyReceipts: true, runHostProtocol: [1] }));
      writeFileSync(join(cwd, "node_modules", "toolroll", "CHANGELOG.md"), "# Changelog\n\n## 0.7.0\n\n- **Fast install.**\n");
      const toolrollSpec = spec["toolroll"] ?? "";
      const isLocal = toolrollSpec.startsWith("file:./");
      if (isLocal) {
        const localFile = join(cwd, toolrollSpec.slice("file:./".length));
        options.onLocalTarball?.(readFileSync(localFile), toolrollSpec);
      }
      const packages: Record<string, { version: string; resolved: string; integrity: string }> = {
        "node_modules/toolroll": {
          version: "0.7.0",
          resolved: isLocal ? `file:${toolrollSpec.slice("file:./".length)}` : `${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`,
          integrity: options.integrity ?? sriOf(TARBALL),
        },
      };
      if (options.includeRegistryDep) {
        packages["node_modules/helper-dep"] = {
          version: "1.0.0",
          resolved: `${REGISTRY}/helper-dep/-/helper-dep-1.0.0.tgz`,
          integrity: sriOf(new TextEncoder().encode("helper-dep")),
        };
      }
      writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages }));
      return { status: 0, stdout: "", stderr: "" };
    }
    return {
      status: 0,
      stdout: "audited 1 package in 1s\n\n1 package has a verified registry signature\n\n1 package has a verified attestation\n",
      stderr: "",
    };
  };
  return { exec, calls };
}

function truncatedResponse(body: Uint8Array, declaredLength: number): Response {
  return new Response(Buffer.from(body), {
    status: 200,
    headers: { "content-length": String(declaredLength) },
  });
}

function failingStreamResponse(firstChunk: Uint8Array): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(firstChunk);
        return;
      }
      controller.error(new Error("connection reset by peer"));
    },
  });
  return new Response(stream, { status: 200 });
}

describe("src/release-tarball.ts validators and strict download", () => {
  test("strict sha512 integrity, URL allowlists, and pinned GitHub URL validation", () => {
    const valid = sriOf(TARBALL);
    expect(isStrictSha512Integrity(valid)).toBe(true);
    expect(sha512MatchesIntegrity(TARBALL, valid)).toBe(true);
    expect(sha512MatchesIntegrity(new TextEncoder().encode("tampered"), valid)).toBe(false);

    for (const bad of [
      "",
      null,
      undefined,
      `sha256-${createHash("sha256").update(TARBALL).digest("base64")}`,
      `${valid} sha256-aaaa`,
      ` ${valid} `,
      "sha512-short==",
    ]) {
      expect(isStrictSha512Integrity(bad), String(bad)).toBe(false);
    }

    expect(isAllowedNpmTarballUrl(`${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`)).toBe(true);
    expect(isAllowedNpmTarballUrl("http://registry.npmjs.org/toolroll/-/toolroll-0.7.0.tgz")).toBe(false);
    expect(isAllowedNpmTarballUrl("https://user:pass@registry.npmjs.org/toolroll/-/toolroll-0.7.0.tgz")).toBe(false);
    expect(isAllowedNpmTarballUrl("https://evil.example/toolroll-0.7.0.tgz")).toBe(false);

    for (const good of [
      "https://github.com/ap9000/toolroll/releases/download/v0.7.0/toolroll-0.7.0.tgz",
      "https://objects.githubusercontent.com/github-production-release-asset/abc",
      "https://release-assets.githubusercontent.com/abc",
      "https://github-releases.githubusercontent.com/abc",
    ]) {
      expect(isAllowedGithubDownloadUrl(good), good).toBe(true);
    }
    for (const bad of [
      "http://github.com/ap9000/toolroll/releases/download/v0.7.0/toolroll-0.7.0.tgz",
      "https://user:pass@github.com/ap9000/toolroll/releases/download/v0.7.0/toolroll-0.7.0.tgz",
      "https://evil.example/toolroll-0.7.0.tgz",
      "https://github.com.evil.example/toolroll-0.7.0.tgz",
    ]) {
      expect(isAllowedGithubDownloadUrl(bad), bad).toBe(false);
    }

    expect(githubReleaseTarballUrl("0.7.0")).toBe("https://github.com/ap9000/toolroll/releases/download/v0.7.0/toolroll-0.7.0.tgz");
    expect(() => githubReleaseTarballUrl("0.7.0-rc.1")).toThrow(/not a release version/);
    expect(() => githubReleaseTarballUrl("../0.7.0")).toThrow(/not a release version/);
  });

  test("fetchStrictTarball refuses partial downloads (HTTP 206, Content-Length mismatch, stream interruption, empty) and untrusted redirects", async () => {
    const ghUrl = githubReleaseTarballUrl("0.7.0");

    // 1. HTTP 206 Partial Content
    const r206 = await fetchStrictTarball(ghUrl, {
      allowedUrl: isAllowedGithubDownloadUrl,
      allowRedirects: true,
      fetchImpl: (async () => new Response(Buffer.from(TARBALL.subarray(0, 8)), { status: 206 })) as typeof fetch,
    });
    expect(r206).toMatchObject({ ok: false, kind: "partial", status: 206 });

    // 2. Content-Length declares more bytes than delivered
    const rTrunc = await fetchStrictTarball(ghUrl, {
      allowedUrl: isAllowedGithubDownloadUrl,
      allowRedirects: true,
      fetchImpl: (async () => truncatedResponse(TARBALL.subarray(0, 10), TARBALL.byteLength)) as typeof fetch,
    });
    expect(rTrunc).toMatchObject({ ok: false, kind: "partial", reason: expect.stringContaining("partial download") });

    // 3. Stream errors mid-transfer
    const rStreamErr = await fetchStrictTarball(ghUrl, {
      allowedUrl: isAllowedGithubDownloadUrl,
      allowRedirects: true,
      fetchImpl: (async () => failingStreamResponse(TARBALL.subarray(0, 8))) as typeof fetch,
    });
    expect(rStreamErr).toMatchObject({ ok: false, kind: "partial", reason: expect.stringContaining("connection reset") });

    // 4. Empty 0-byte download
    const rEmpty = await fetchStrictTarball(ghUrl, {
      allowedUrl: isAllowedGithubDownloadUrl,
      allowRedirects: true,
      fetchImpl: (async () => new Response(Buffer.alloc(0), { status: 200 })) as typeof fetch,
    });
    expect(rEmpty).toMatchObject({ ok: false, kind: "partial", reason: "empty download" });

    // 5. Untrusted redirect host is refused without following it
    const requested: string[] = [];
    const rEvilRedirect = await fetchStrictTarball(ghUrl, {
      allowedUrl: isAllowedGithubDownloadUrl,
      allowRedirects: true,
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input);
        requested.push(url);
        return new Response(null, { status: 302, headers: { location: "https://evil.example/toolroll-0.7.0.tgz" } });
      }) as typeof fetch,
    });
    expect(rEvilRedirect).toMatchObject({ ok: false, kind: "error", reason: expect.stringContaining("redirect target rejected") });
    expect(requested).toEqual([ghUrl]);

    // 6. Unavailable status classification (404 -> unavailable)
    const r404 = await fetchStrictTarball(`${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`, {
      allowedUrl: isAllowedNpmTarballUrl,
      allowRedirects: false,
      fetchImpl: (async () => new Response("not found", { status: 404 })) as typeof fetch,
    });
    expect(r404).toMatchObject({ ok: false, kind: "unavailable", status: 404 });
  });

  test("resolveVerifiedTarball falls back to polling npm when GitHub is refused or unreachable", async () => {
    const release = {
      version: "0.7.0",
      tarball: `${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`,
      integrity: sriOf(TARBALL),
    };
    let clock = 10_000;
    let npmCalls = 0;
    const res = await resolveVerifiedTarball(release, {
      downloadNpm: async () => {
        npmCalls += 1;
        if (npmCalls < 3) throw new TarballUnavailableError(404, "HTTP 404");
        return TARBALL;
      },
      downloadGithub: async () => { throw new Error("connect ECONNREFUSED github.com"); },
      now: () => new Date(clock),
      sleep: async ms => { clock += ms; },
      waitMs: 5_000,
      pollMs: 1_000,
    });
    expect(res).toEqual({ ok: true, bytes: TARBALL, source: "npm" });
    expect(npmCalls).toBe(3);
  });
});

describe("toolroll update fast-install via npm-integrity-verified GitHub release mirror", () => {
  test("GitHub bytes matching npm dist.integrity install through the same staging, health, and rollback path", async () => {
    const f = fixture();
    try {
      const version = "0.7.0";
      const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
      const ghUrl = githubReleaseTarballUrl(version);
      const ghAssetUrl = "https://objects.githubusercontent.com/github-production-release-asset-123/toolroll-0.7.0.tgz";
      const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
      const seenUrls: string[] = [];
      let localTarballBytes: Uint8Array | null = null;
      let localTarballSpec: string | null = null;

      const npm = scriptedDualNpm({
        includeRegistryDep: true,
        onLocalTarball: (bytes, spec) => {
          localTarballBytes = new Uint8Array(bytes);
          localTarballSpec = spec;
        },
      });
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        seenUrls.push(url);
        if (url === `${REGISTRY}/toolroll/${version}`) {
          return new Response(JSON.stringify({
            version,
            dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
          }), { status: 200 });
        }
        if (url === npmTarballUrl) return new Response("CDN lagging", { status: 404 });
        if (url === ghUrl) return new Response(null, { status: 302, headers: { location: ghAssetUrl } });
        if (url === ghAssetUrl) {
          return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
        }
        if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
        throw new Error(`unexpected URL: ${url}`);
      }) as typeof fetch;

      let clock = Date.parse("2026-12-11T00:00:00Z");
      const machine = machineSystem(join(f.root, "home"), {}, {
        exec: npm.exec,
        fetch: fakeFetch,
        now: () => new Date(clock),
        sleep: async ms => { clock += ms; },
        npmTarballWaitMs: 2_000,
        npmTarballPollMs: 100,
      });

      const outcome = await f.start(machineOverrides(machine));

      expect(outcome.ok).toBe(true);
      const j = outcome.journal!;
      expect(j.phase).toBe("complete");
      expect(j.steps.map(s => s.phase)).toEqual([...UPDATE_STEPS, "complete"]);
      // Downloaded from GitHub (via allowlisted redirect) and never fetched a manifest.
      expect(seenUrls).toContain(ghUrl);
      expect(seenUrls).toContain(ghAssetUrl);
      expect(seenUrls.some(u => u.includes("manifest"))).toBe(false);
      // Installed exact verified local tarball and cleaned up the temporary .tgz afterwards.
      expect(localTarballSpec).toBe("file:./.verified-toolroll-0.7.0.tgz");
      expect(localTarballBytes).toEqual(TARBALL);
      expect(existsSync(join(j.stageDir, "runtime", ".verified-toolroll-0.7.0.tgz"))).toBe(false);
      // npm install + npm audit signatures ran (since a registry dependency exists in lockfile).
      expect(npm.calls.map(c => c.args[0])).toEqual(["install", "audit"]);
      // Same switch, backup, and rollback path works cleanly.
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(j.to.dist, "bin.js"));
      expect(existsSync(j.backupPath!)).toBe(true);
      const rollback = await startRuntimeRollback(
        { stateDir: f.stateDir, databaseFile: f.databaseFile, current: j.to, actor: "ada", when: "now" },
        f.system,
      );
      expect(rollback.ok).toBe(true);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
    } finally { f.close(); }
  });

  test("mismatched GitHub bytes are refused (even with a forged manifest), and fall back to npm when npm catches up", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const tamperedBytes = new TextEncoder().encode("tampered-github-release-tarball");

    // Case A: npm stays 404 -> refused, nothing changed.
    {
      const f = fixture();
      try {
        const npm = scriptedDualNpm();
        const seen: string[] = [];
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          seen.push(url);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) return new Response("not yet", { status: 404 });
          if (url === ghUrl) {
            return new Response(Buffer.from(tamperedBytes), { status: 200, headers: { "content-length": String(tamperedBytes.byteLength) } });
          }
          if (url.endsWith(".manifest.json")) {
            return new Response(JSON.stringify({
              name: "toolroll", version, tarball: `toolroll-${version}.tgz`,
              size: tamperedBytes.byteLength, sha256: sha256Hex(tamperedBytes), integrity: sriOf(tamperedBytes),
            }), { status: 200 });
          }
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          npmTarballWaitMs: 300,
          npmTarballPollMs: 100,
        });

        const outcome = await f.start({
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          ...machineOverrides(machine),
        });

        expect(outcome.ok).toBe(false);
        expect(outcome.phase).toBe("refused");
        expect(outcome.message).toMatch(/did not match the npm registry's sha512 integrity.*Nothing was changed/);
        expect(npm.calls).toEqual([]);
        expect(seen.some(u => u.endsWith(".manifest.json"))).toBe(false);
        for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
        expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
      } finally { f.close(); }
    }

    // Case B: GitHub mismatches, then npm CDN serves the real tarball on poll -> installs from npm.
    {
      const f = fixture();
      try {
        const npm = scriptedDualNpm();
        let npmTarballTries = 0;
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) {
            npmTarballTries += 1;
            if (npmTarballTries < 2) return new Response("not yet", { status: 404 });
            return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
          }
          if (url === ghUrl) return new Response(Buffer.from(tamperedBytes), { status: 200 });
          if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          npmTarballWaitMs: 1_000,
          npmTarballPollMs: 100,
        });

        const outcome = await f.start({
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          ...machineOverrides(machine),
        });

        expect(outcome.ok).toBe(true);
        expect(outcome.phase).toBe("complete");
        expect(npmTarballTries).toBe(2);
        // Installed by registry name (not local file:) because it fell back to npm.
        expect(npm.calls[0]?.spec).toEqual({ toolroll: "0.7.0" });
      } finally { f.close(); }
    }
  });

  test("version not listed in npm packument (or missing sha512 integrity) is refused without ever contacting GitHub", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;

    for (const packumentResponse of [
      () => new Response("Not Found", { status: 404 }),
      () => new Response(JSON.stringify({
        version,
        dist: { tarball: npmTarballUrl, integrity: "", attestations: { url: attestUrl } },
      }), { status: 200 }),
      () => new Response(JSON.stringify({
        version,
        dist: { tarball: npmTarballUrl, integrity: `sha256-${createHash("sha256").update(TARBALL).digest("base64")}`, attestations: { url: attestUrl } },
      }), { status: 200 }),
    ]) {
      const f = fixture();
      try {
        const npm = scriptedDualNpm();
        const requestedUrls: string[] = [];
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url === `${REGISTRY}/toolroll/${version}`) return packumentResponse();
          throw new Error(`should not have requested ${url}`);
        }) as typeof fetch;

        const machine = machineSystem(join(f.root, "home"), {}, { exec: npm.exec, fetch: fakeFetch });
        const outcome = await f.start(machineOverrides(machine));

        expect(outcome.ok).toBe(false);
        expect(outcome.phase).toBe("refused");
        expect(requestedUrls.some(u => u.includes("github.com"))).toBe(false);
        expect(npm.calls).toEqual([]);
      } finally { f.close(); }
    }
  });

  test("GitHub unreachable (network error or 503) falls back to polling npm and installs once npm serves the tarball", async () => {
    for (const ghFailure of [
      () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED")),
      () => Promise.resolve(new Response("Service Unavailable", { status: 503 })),
    ]) {
      const f = fixture();
      try {
        const version = "0.7.0";
        const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
        const ghUrl = githubReleaseTarballUrl(version);
        const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
        const npm = scriptedDualNpm();
        let npmAttempts = 0;
        let ghAttempts = 0;

        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) {
            npmAttempts += 1;
            if (npmAttempts < 3) return new Response("CDN still catching up", { status: 404 });
            return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
          }
          if (url === ghUrl) {
            ghAttempts += 1;
            return ghFailure();
          }
          if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          npmTarballWaitMs: 2_000,
          npmTarballPollMs: 200,
        });

        const outcome = await f.start({
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          ...machineOverrides(machine),
        });

        expect(outcome.ok).toBe(true);
        expect(outcome.phase).toBe("complete");
        expect(ghAttempts).toBe(1);
        expect(npmAttempts).toBe(3);
        expect(npm.calls[0]?.spec).toEqual({ toolroll: "0.7.0" });
      } finally { f.close(); }
    }
  });

  test("partial download from GitHub (HTTP 206, truncated Content-Length, stream error) is refused and never installed", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;

    for (const partialGh of [
      () => new Response(Buffer.from(TARBALL.subarray(0, 10)), { status: 206 }),
      () => truncatedResponse(TARBALL.subarray(0, 12), TARBALL.byteLength),
      () => failingStreamResponse(TARBALL.subarray(0, 8)),
    ]) {
      const f = fixture();
      try {
        const npm = scriptedDualNpm();
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) return new Response("not found", { status: 404 });
          if (url === ghUrl) return partialGh();
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          npmTarballWaitMs: 200,
          npmTarballPollMs: 100,
        });

        const outcome = await f.start({
          now: () => new Date(clock),
          sleep: async ms => { clock += ms; },
          ...machineOverrides(machine),
        });

        expect(outcome.ok).toBe(false);
        expect(outcome.phase).toBe("refused");
        expect(outcome.message).toMatch(/partial download|Nothing was changed/);
        expect(npm.calls).toEqual([]);
      } finally { f.close(); }
    }
  });

  test("when npm metadata lacks dist.integrity, updater never uses GitHub mirror and retries npm on schedule until it recovers or times out", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;

    // 1. Attempts 1-2 lack dist.integrity; attempt 3 recovers valid sha512 integrity + npm tarball -> installs from npm without ever calling GitHub.
    const fRecover = fixture();
    try {
      const npm = scriptedDualNpm();
      let metadataCalls = 0;
      const requestedUrls: string[] = [];
      const sleeps: number[] = [];
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === `${REGISTRY}/toolroll/${version}`) {
          metadataCalls += 1;
          return new Response(JSON.stringify({
            version,
            dist: {
              tarball: npmTarballUrl,
              ...(metadataCalls >= 3 ? { integrity: sriOf(TARBALL) } : {}),
              attestations: { url: attestUrl },
            },
          }), { status: 200 });
        }
        if (url === npmTarballUrl) {
          return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
        }
        if (url === ghUrl) {
          return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
        }
        if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
        throw new Error(`unexpected URL: ${url}`);
      }) as typeof fetch;

      let clock = Date.parse("2026-12-11T00:00:00Z");
      const sleepSpy = async (ms: number) => { sleeps.push(ms); clock += ms; };
      const machine = machineSystem(join(fRecover.root, "home"), {}, {
        exec: npm.exec,
        fetch: fakeFetch,
        now: () => new Date(clock),
        sleep: sleepSpy,
        npmTarballWaitMs: 500,
        npmTarballPollMs: 100,
      });

      const outcome = await fRecover.start({
        now: () => new Date(clock),
        sleep: sleepSpy,
        ...machineOverrides(machine),
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.phase).toBe("complete");
      expect(metadataCalls).toBe(3);
      expect(sleeps).toEqual([100, 100]);
      expect(requestedUrls.some(u => u.includes("github.com"))).toBe(false);
      expect(npm.calls[0]?.spec).toEqual({ toolroll: "0.7.0" });
    } finally { fRecover.close(); }

    // 2. When dist.integrity never recovers before waitMs elapses, retries on schedule, never calls GitHub, and refuses.
    const fTimeout = fixture();
    try {
      const npm = scriptedDualNpm();
      let metadataCalls = 0;
      const requestedUrls: string[] = [];
      const sleeps: number[] = [];
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === `${REGISTRY}/toolroll/${version}`) {
          metadataCalls += 1;
          return new Response(JSON.stringify({
            version,
            dist: { tarball: npmTarballUrl, attestations: { url: attestUrl } },
          }), { status: 200 });
        }
        throw new Error(`should not have requested ${url}`);
      }) as typeof fetch;

      let clock = Date.parse("2026-12-11T00:00:00Z");
      const sleepSpy = async (ms: number) => { sleeps.push(ms); clock += ms; };
      const machine = machineSystem(join(fTimeout.root, "home"), {}, {
        exec: npm.exec,
        fetch: fakeFetch,
        now: () => new Date(clock),
        sleep: sleepSpy,
        npmTarballWaitMs: 300,
        npmTarballPollMs: 100,
      });

      const outcome = await fTimeout.start({
        now: () => new Date(clock),
        sleep: sleepSpy,
        ...machineOverrides(machine),
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toContain("has no valid sha512 integrity in the npm registry metadata");
      expect(metadataCalls).toBe(4);
      expect(sleeps).toEqual([100, 100, 100]);
      expect(requestedUrls.some(u => u.includes("github.com"))).toBe(false);
      expect(npm.calls).toEqual([]);
    } finally { fTimeout.close(); }

    // 3. Cancellation mid-wait stops retrying immediately.
    let clock = 0;
    let calls = 0;
    let cancelled = false;
    const cancelledRes = await resolveReleaseWithIntegrity(version, {
      fetchRelease: async v => {
        calls += 1;
        return { version: v, tarball: npmTarballUrl, integrity: "" };
      },
      validateRelease: () => {},
      now: () => new Date(clock),
      sleep: async ms => { clock += ms; cancelled = true; },
      waitMs: 500,
      pollMs: 100,
      cancelled: () => cancelled,
    });
    expect(cancelledRes).toEqual({ ok: false, cancelled: true, reason: "cancelled" });
    expect(calls).toBe(1);
  });
});

describe("rm-163: fresh npm version metadata read with CDN bypass and strict host allowlist", () => {
  test("isAllowedNpmMetadataUrl allows only exact HTTPS allowlisted npm hosts without credentials or custom ports", () => {
    expect([...ALLOWED_NPM_METADATA_HOSTS]).toEqual(["registry.npmjs.org"]);
    for (const good of [
      "https://registry.npmjs.org/toolroll/0.9.167?_=1797000000-abcd1234",
      "https://registry.npmjs.org/toolroll/0.9.167",
      "https://REGISTRY.NPMJS.ORG:443/toolroll/0.9.167?_=1",
    ]) {
      expect(isAllowedNpmMetadataUrl(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "http://registry.npmjs.org/toolroll/0.9.167",
      "https://registry.npmjs.org:8443/toolroll/0.9.167",
      "https://user:pass@registry.npmjs.org/toolroll/0.9.167",
      "https://registry.npmjs.org.evil.example/toolroll/0.9.167",
      "https://evil.example/toolroll/0.9.167",
      "https://replicate.npmjs.com/toolroll",
    ]) {
      expect(isAllowedNpmMetadataUrl(bad), bad).toBe(false);
    }
  });

  test("fetchNpmReleaseMetadata accepts fresh CDN-bypass read for 0.9.167 with no-cache headers and cache-busting query", async () => {
    const version = "0.9.167";
    const tarball = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const integrity = sriOf(TARBALL);
    const seen: { url: string; headers: Headers; init: RequestInit | undefined }[] = [];

    const result = await fetchNpmReleaseMetadata(version, {
      cacheBust: () => "bust-09167",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        seen.push({ url, headers: new Headers(init?.headers), init });
        if (url === `${REGISTRY}/toolroll/${version}?_=bust-09167`) {
          return new Response(JSON.stringify({
            name: "toolroll",
            version,
            dist: { tarball, integrity, attestations: { url: attestUrl } },
          }), { status: 200 });
        }
        throw new Error(`normal endpoint should not be called when fresh succeeds: ${url}`);
      }) as typeof fetch,
    });

    expect(result).toEqual({
      ok: true,
      source: "bypass",
      url: `${REGISTRY}/toolroll/${version}?_=bust-09167`,
      release: { version, tarball, integrity, attestations: attestUrl },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.get("accept")).toBe("application/json");
    expect(seen[0]!.headers.get("cache-control")).toBe("no-cache");
    expect(seen[0]!.headers.get("pragma")).toBe("no-cache");
    expect(seen[0]!.init?.redirect).toBe("error");
    expect(seen[0]!.init?.credentials).toBe("omit");
    expect(seen[0]!.init?.referrerPolicy).toBe("no-referrer");
  });

  test("fetchNpmReleaseMetadata refuses wrong host (registry option, redirect, response.url, dist.tarball) without falling back", async () => {
    const version = "0.9.167";
    const integrity = sriOf(TARBALL);

    // 1. Non-allowlisted registry option is refused before fetch is ever called.
    for (const badRegistry of [
      "https://evil.example",
      "http://registry.npmjs.org",
      "https://registry.npmjs.org:8443",
      "https://user:pass@registry.npmjs.org",
      "https://registry.npmjs.org.evil.example",
      "https://replicate.npmjs.com",
    ]) {
      let called = false;
      const res = await fetchNpmReleaseMetadata(version, {
        registry: badRegistry,
        fetchImpl: (async () => { called = true; return new Response("{}", { status: 200 }); }) as typeof fetch,
      });
      expect(res.ok, badRegistry).toBe(false);
      if (!res.ok) expect(res.kind, badRegistry).toBe("untrusted-host");
      expect(called, badRegistry).toBe(false);
    }

    // 2. Redirect to an untrusted host on fresh endpoint fails closed without falling back.
    {
      const urls: string[] = [];
      const res = await fetchNpmReleaseMetadata(version, {
        cacheBust: () => "b1",
        fetchImpl: (async (input: string | URL | Request) => {
          urls.push(String(input));
          return new Response(null, { status: 302, headers: { location: "https://evil.example/toolroll/0.9.167" } });
        }) as typeof fetch,
      });
      expect(res).toMatchObject({ ok: false, kind: "untrusted-host" });
      expect(urls).toEqual([`${REGISTRY}/toolroll/${version}?_=b1`]);
    }

    // 3. Response whose final URL is on an untrusted host fails closed without falling back.
    {
      const urls: string[] = [];
      const res = await fetchNpmReleaseMetadata(version, {
        cacheBust: () => "b2",
        fetchImpl: (async (input: string | URL | Request) => {
          urls.push(String(input));
          const fakeRes = new Response(JSON.stringify({
            name: "toolroll",
            version,
            dist: { tarball: `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`, integrity },
          }), { status: 200 });
          Object.defineProperty(fakeRes, "url", { value: "https://evil.example/toolroll/0.9.167" });
          return fakeRes;
        }) as typeof fetch,
      });
      expect(res).toMatchObject({ ok: false, kind: "untrusted-host" });
      expect(urls).toEqual([`${REGISTRY}/toolroll/${version}?_=b2`]);
    }

    // 4. Fresh response pointing dist.tarball at an untrusted host fails closed without falling back.
    {
      const urls: string[] = [];
      const res = await fetchNpmReleaseMetadata(version, {
        cacheBust: () => "b3",
        fetchImpl: (async (input: string | URL | Request) => {
          urls.push(String(input));
          return new Response(JSON.stringify({
            name: "toolroll",
            version,
            dist: { tarball: "https://evil.example/toolroll-0.9.167.tgz", integrity },
          }), { status: 200 });
        }) as typeof fetch,
      });
      expect(res).toMatchObject({ ok: false, kind: "untrusted-host" });
      expect(urls).toEqual([`${REGISTRY}/toolroll/${version}?_=b3`]);
    }
  });

  test("fetchNpmReleaseMetadata falls back to normal registry read when fresh endpoint is unavailable", async () => {
    const version = "0.9.167";
    const tarball = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const integrity = sriOf(TARBALL);

    for (const freshFailure of [
      () => Promise.reject(new TypeError("fresh connection reset")),
      () => Promise.resolve(new Response("Service Unavailable", { status: 503 })),
      () => Promise.resolve(new Response("Not Found", { status: 404 })),
      () => Promise.resolve(new Response("<html>edge error</html>", { status: 200 })),
    ]) {
      const seen: string[] = [];
      const res = await fetchNpmReleaseMetadata(version, {
        cacheBust: () => "fb",
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          seen.push(url);
          if (url === `${REGISTRY}/toolroll/${version}?_=fb`) return freshFailure();
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball, integrity, attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch,
      });

      expect(res).toEqual({
        ok: true,
        source: "registry",
        url: `${REGISTRY}/toolroll/${version}`,
        release: { version, tarball, integrity, attestations: attestUrl },
      });
      expect(seen).toEqual([`${REGISTRY}/toolroll/${version}?_=fb`, `${REGISTRY}/toolroll/${version}`]);
    }
  });

  test("updater installs immediately via fresh metadata + verified mirror when normal CDN metadata and tarball lag, and handles ETARGET when npm tarball succeeds ahead of CDN packument", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const integrity = sriOf(TARBALL);

    // Case A: fresh metadata succeeds while normal registry URL is still 404 and npm tarball is 404 -> uses verified GitHub mirror.
    {
      const f = fixture();
      try {
        const npm = scriptedDualNpm({ includeRegistryDep: true });
        const seen: string[] = [];
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          seen.push(url);
          if (url === `${REGISTRY}/toolroll/${version}?_=fresh-a`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity, attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === `${REGISTRY}/toolroll/${version}`) return new Response("stale CDN 404", { status: 404 });
          if (url === npmTarballUrl) return new Response("tarball CDN lag", { status: 404 });
          if (url === ghUrl) {
            return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
          }
          if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          cacheBust: () => "fresh-a",
          npmTarballWaitMs: 500,
          npmTarballPollMs: 100,
        });
        const outcome = await f.start(machineOverrides(machine));
        expect(outcome.ok).toBe(true);
        expect(outcome.phase).toBe("complete");
        expect(seen).toContain(`${REGISTRY}/toolroll/${version}?_=fresh-a`);
        expect(seen).not.toContain(`${REGISTRY}/toolroll/${version}`);
        expect(seen).toContain(ghUrl);
      } finally { f.close(); }
    }

    // Case B: fresh metadata + npm tarball succeed, npm install hits ETARGET on stale CDN packument -> falls back to verified local tarball.
    {
      const f = fixture();
      try {
        const dual = scriptedDualNpm({ includeRegistryDep: true });
        let installCount = 0;
        const exec: NonNullable<Parameters<typeof machineSystem>[2]>["exec"] = (cmd, args, opts) => {
          if (args[0] === "install") {
            installCount += 1;
            if (installCount === 1) {
              return { status: 1, stdout: "", stderr: "npm error code ETARGET\nnpm error notarget No matching version found for toolroll@0.7.0." };
            }
          }
          return dual.exec(cmd, args, opts);
        };
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}?_=fresh-b`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity, attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) {
            return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
          }
          if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        const machine = machineSystem(join(f.root, "home"), {}, {
          exec,
          fetch: fakeFetch,
          cacheBust: () => "fresh-b",
        });
        const outcome = await f.start(machineOverrides(machine));
        expect(outcome.ok).toBe(true);
        expect(outcome.phase).toBe("complete");
        expect(installCount).toBe(2);
        expect(dual.calls[0]?.spec).toEqual({ toolroll: "file:./.verified-toolroll-0.7.0.tgz" });
      } finally { f.close(); }
    }

    // Case C: fresh metadata returns valid sha512 integrity, but npm tarball bytes mismatch -> refused, nothing installed.
    {
      const f = fixture();
      try {
        const npm = scriptedDualNpm();
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}?_=fresh-c`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity, attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) {
            const bad = new TextEncoder().encode("tampered-npm-tarball");
            return new Response(Buffer.from(bad), { status: 200, headers: { "content-length": String(bad.byteLength) } });
          }
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch;

        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: npm.exec,
          fetch: fakeFetch,
          cacheBust: () => "fresh-c",
        });
        const outcome = await f.start(machineOverrides(machine));
        expect(outcome.ok).toBe(false);
        expect(outcome.phase).toBe("refused");
        expect(outcome.message).toContain("does not match the registry's checksum");
        expect(npm.calls).toEqual([]);
      } finally { f.close(); }
    }
  });

  test("P2 proxy: fresh metadata, normal metadata, latestVersionNow, and GitHub mirror downloads ignore NODE_USE_ENV_PROXY / HTTP(S)_PROXY", async () => {
    await expect(directNodeHttpsFetch("http://registry.npmjs.org/toolroll/0.9.167")).rejects.toThrow(/https: URL/);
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
    const home = mkdtempSync(join(tmpdir(), "so-proxy-test-updater-"));
    try {
      await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
      await new Promise<void>(done => target.listen(0, "127.0.0.1", done));
      const proxyPort = (proxy.address() as net.AddressInfo).port;
      const targetPort = (target.address() as net.AddressInfo).port;
      const tarballModUrl = pathToFileURL(resolve("src/release-tarball.ts")).href;
      const releasesModUrl = pathToFileURL(resolve("src/releases.ts")).href;
      const sharedModUrl = pathToFileURL(resolve("src/npm-release-shared.mjs")).href;

      const script = [
        `import { fetchNpmReleaseMetadata, fetchStrictTarball, githubReleaseTarballUrl, isAllowedGithubDownloadUrl } from ${JSON.stringify(tarballModUrl)};`,
        `import { latestVersionNow } from ${JSON.stringify(releasesModUrl)};`,
        `import { directNodeHttpsFetch } from ${JSON.stringify(sharedModUrl)};`,
        `const targetBase = "https://127.0.0.1:${targetPort}";`,
        // Control: plain fetch MUST route through the configured proxy so the test proves env proxy is active.
        `try { await fetch(targetBase + "/control", { signal: AbortSignal.timeout(2000) }); } catch {}`,
        `const rewriteToTarget = (input, init) => {`,
        `  const rewritten = String(input).replace(/^https:\\/\\/(?:registry\\.npmjs\\.org|github\\.com)/, targetBase);`,
        `  return fetch(rewritten, init);`,
        `};`,
        // 1. Fresh metadata + normal registry fallback (2 direct target attempts).
        `await fetchNpmReleaseMetadata("0.9.167", { fetchImpl: rewriteToTarget, timeoutMs: 2000, cacheBust: () => "proxy-1" });`,
        // 2. GitHub mirror download (1 direct target attempt).
        `await fetchStrictTarball(githubReleaseTarballUrl("0.9.167"), { allowedUrl: isAllowedGithubDownloadUrl, allowRedirects: true, fetchImpl: rewriteToTarget, timeoutMs: 2000 });`,
        // 3. latestVersionNow fresh + normal fallback (2 direct target attempts).
        `try { await latestVersionNow({ fetch: rewriteToTarget, cacheBust: () => "proxy-2" }); } catch {}`,
        // 4. Zero-node_modules directNodeHttpsFetch fallback (1 direct target attempt).
        `try { await directNodeHttpsFetch(targetBase + "/node-https-direct", { signal: AbortSignal.timeout(2000) }); } catch {}`,
      ].join("\n");

      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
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
      // Exactly the 1 control fetch hit the proxy; ZERO updater requests hit the proxy.
      expect(proxyHits).toEqual([`CONNECT 127.0.0.1:${targetPort}`]);
      // Fresh + fallback metadata (2) + GitHub mirror (1) + latestVersionNow fresh + fallback (2) + directNodeHttpsFetch (1) = 6 direct connections.
      expect(targetHits).toBe(6);
    } finally {
      proxy.close();
      target.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("P2 disagreement fallback: fresh metadata naming wrong package/version or lacking strict sha512 integrity falls back to normal registry read in updater", async () => {
    const version = "0.9.167";
    const tarball = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const integrity = sriOf(TARBALL);

    // 1. Direct fetchNpmReleaseMetadata fallback cases: wrong package name, wrong version, missing tarball, missing/empty/non-sha512 integrity.
    const freshDisagreements: { label: string; body: Record<string, unknown> }[] = [
      { label: "wrong package name", body: { name: "other-pkg", version, dist: { tarball, integrity, attestations: { url: attestUrl } } } },
      { label: "wrong version", body: { name: "toolroll", version: "0.9.166", dist: { tarball, integrity, attestations: { url: attestUrl } } } },
      { label: "missing tarball", body: { name: "toolroll", version, dist: { integrity, attestations: { url: attestUrl } } } },
      { label: "missing integrity", body: { name: "toolroll", version, dist: { tarball, attestations: { url: attestUrl } } } },
      { label: "empty integrity", body: { name: "toolroll", version, dist: { tarball, integrity: "", attestations: { url: attestUrl } } } },
      { label: "downgraded sha256 integrity", body: { name: "toolroll", version, dist: { tarball, integrity: `sha256-${createHash("sha256").update(TARBALL).digest("base64")}`, attestations: { url: attestUrl } } } },
    ];

    for (const one of freshDisagreements) {
      const seen: string[] = [];
      const res = await fetchNpmReleaseMetadata(version, {
        cacheBust: () => "disagree-1",
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          seen.push(url);
          if (url === `${REGISTRY}/toolroll/${version}?_=disagree-1`) {
            return new Response(JSON.stringify(one.body), { status: 200 });
          }
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball, integrity, attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          throw new Error(`unexpected URL (${one.label}): ${url}`);
        }) as typeof fetch,
      });

      expect(res, one.label).toEqual({
        ok: true,
        source: "registry",
        url: `${REGISTRY}/toolroll/${version}`,
        release: { version, tarball, integrity, attestations: attestUrl },
      });
      expect(seen, one.label).toEqual([
        `${REGISTRY}/toolroll/${version}?_=disagree-1`,
        `${REGISTRY}/toolroll/${version}`,
      ]);
    }

    // 2. End-to-end updater (machineSystem): when fresh metadata lacks dist.integrity, updater immediately tries normal registry read
    //    instead of retrying fresh only, and completes the update on attempt 1.
    const updVer = "0.7.0";
    const updTarball = `${REGISTRY}/toolroll/-/toolroll-${updVer}.tgz`;
    const updAttest = `${REGISTRY}/-/npm/v1/attestations/toolroll@${updVer}`;
    const f = fixture();
    try {
      const npm = scriptedDualNpm();
      const seen: string[] = [];
      const sleeps: number[] = [];
      let clock = Date.parse("2026-12-11T00:00:00Z");
      const sleepSpy = async (ms: number) => { sleeps.push(ms); clock += ms; };
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        if (url === `${REGISTRY}/toolroll/${updVer}?_=fresh-no-int`) {
          return new Response(JSON.stringify({
            name: "toolroll",
            version: updVer,
            dist: { tarball: updTarball, integrity: "", attestations: { url: updAttest } },
          }), { status: 200 });
        }
        if (url === `${REGISTRY}/toolroll/${updVer}`) {
          return new Response(JSON.stringify({
            name: "toolroll",
            version: updVer,
            dist: { tarball: updTarball, integrity, attestations: { url: updAttest } },
          }), { status: 200 });
        }
        if (url === updTarball) {
          return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
        }
        if (url === updAttest) return new Response(JSON.stringify(provenance()), { status: 200 });
        throw new Error(`unexpected URL: ${url}`);
      }) as typeof fetch;

      const machine = machineSystem(join(f.root, "home"), {}, {
        exec: npm.exec,
        fetch: fakeFetch,
        cacheBust: () => "fresh-no-int",
        now: () => new Date(clock),
        sleep: sleepSpy,
        npmTarballWaitMs: 500,
        npmTarballPollMs: 100,
      });
      const outcome = await f.start({
        now: () => new Date(clock),
        sleep: sleepSpy,
        ...machineOverrides(machine),
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.phase).toBe("complete");
      expect(sleeps).toEqual([]);
      expect(seen.slice(0, 2)).toEqual([
        `${REGISTRY}/toolroll/${updVer}?_=fresh-no-int`,
        `${REGISTRY}/toolroll/${updVer}`,
      ]);
    } finally { f.close(); }

    // 3. When fresh lacks integrity AND normal CDN still returns 404 on attempt 1, updater retries on schedule until
    //    strict sha512 integrity appears on attempt 2 (never calling GitHub on attempt 1).
    const fRetry = fixture();
    try {
      const npm = scriptedDualNpm();
      const seen: string[] = [];
      const sleeps: number[] = [];
      let attempt = 0;
      let clock = Date.parse("2026-12-11T00:00:00Z");
      const sleepSpy = async (ms: number) => { sleeps.push(ms); clock += ms; };
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        seen.push(url);
        if (url.startsWith(`${REGISTRY}/toolroll/${updVer}?_=`)) {
          attempt += 1;
          return new Response(JSON.stringify({
            name: "toolroll",
            version: updVer,
            dist: {
              tarball: updTarball,
              ...(attempt >= 2 ? { integrity } : {}),
              attestations: { url: updAttest },
            },
          }), { status: 200 });
        }
        if (url === `${REGISTRY}/toolroll/${updVer}`) {
          return new Response("stale CDN 404", { status: 404 });
        }
        if (url === updTarball) {
          return new Response(Buffer.from(TARBALL), { status: 200, headers: { "content-length": String(TARBALL.byteLength) } });
        }
        if (url === updAttest) return new Response(JSON.stringify(provenance()), { status: 200 });
        throw new Error(`unexpected URL: ${url}`);
      }) as typeof fetch;

      const machine = machineSystem(join(fRetry.root, "home"), {}, {
        exec: npm.exec,
        fetch: fakeFetch,
        cacheBust: () => `retry-${attempt + 1}`,
        now: () => new Date(clock),
        sleep: sleepSpy,
        npmTarballWaitMs: 500,
        npmTarballPollMs: 100,
      });
      const outcome = await fRetry.start({
        now: () => new Date(clock),
        sleep: sleepSpy,
        ...machineOverrides(machine),
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.phase).toBe("complete");
      expect(attempt).toBe(2);
      expect(sleeps).toEqual([100]);
      expect(seen.some(u => u.includes("github.com"))).toBe(false);
    } finally { fRetry.close(); }
  });
});
