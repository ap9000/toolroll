import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  TarballUnavailableError,
  fetchStrictTarball,
  githubReleaseTarballUrl,
  isAllowedGithubDownloadUrl,
  isAllowedNpmTarballUrl,
  isStrictSha512Integrity,
  resolveReleaseWithIntegrity,
  resolveVerifiedTarball,
  sha512MatchesIntegrity,
} from "./release-tarball.js";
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
