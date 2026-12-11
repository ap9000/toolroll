/**
 * Attack suite (rm-142): a GitHub release asset that differs from the npm registry's
 * `dist.integrity` (SHA-512) must NEVER be installed, even when paired with a forged
 * GitHub release manifest, an untrusted redirect, a partial download, or a missing/
 * downgraded npm integrity field.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { githubReleaseTarballUrl } from "../../src/release-tarball.js";
import { REGISTRY } from "../../src/releases.js";
import { machineSystem, type UpdateSystem } from "../../src/toolroll-update.js";
import { runCli } from "../../scripts/npm-cdn-wait.mjs";
import { installPublished } from "../../scripts/upgrade-path.mjs";
import { TARBALL, fixture, provenance, sha512 } from "../toolroll-update-kit.js";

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

describe("attack: a GitHub release asset differing from npm dist.integrity is never installed", () => {
  test("tampered GitHub release tarball + forged matching GitHub manifest is refused before install", async () => {
    const f = fixture();
    try {
      const version = "0.7.0";
      const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
      const ghTarballUrl = githubReleaseTarballUrl(version);
      const ghManifestUrl = `https://github.com/ap9000/toolroll/releases/download/v${version}/toolroll-${version}.manifest.json`;
      const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
      const attackerTarball = new TextEncoder().encode("attacker-backdoored-toolroll-0.7.0");
      const forgedManifest = JSON.stringify({
        name: "toolroll",
        version,
        tarball: `toolroll-${version}.tgz`,
        size: attackerTarball.byteLength,
        sha256: sha256Hex(attackerTarball),
        integrity: sriOf(attackerTarball),
      });

      const npmCalls: string[][] = [];
      const requestedUrls: string[] = [];
      const exec = (_command: string, args: string[]) => {
        npmCalls.push(args);
        return { status: 0, stdout: "", stderr: "" };
      };
      const fakeFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url === `${REGISTRY}/toolroll/${version}`) {
          return new Response(JSON.stringify({
            version,
            dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
          }), { status: 200 });
        }
        if (url === npmTarballUrl) return new Response("CDN lag", { status: 404 });
        if (url === ghTarballUrl) {
          return new Response(Buffer.from(attackerTarball), {
            status: 200,
            headers: { "content-length": String(attackerTarball.byteLength) },
          });
        }
        if (url === ghManifestUrl) return new Response(forgedManifest, { status: 200 });
        if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
        throw new Error(`unexpected URL: ${url}`);
      }) as typeof fetch;

      let clock = Date.parse("2026-12-11T00:00:00Z");
      const machine = machineSystem(join(f.root, "home"), {}, {
        exec,
        fetch: fakeFetch,
        now: () => new Date(clock),
        sleep: async ms => { clock += ms; },
        npmTarballWaitMs: 250,
        npmTarballPollMs: 100,
      });

      const outcome = await f.start({
        now: () => new Date(clock),
        sleep: async ms => { clock += ms; },
        ...machineOverrides(machine),
      });

      expect(outcome.ok).toBe(false);
      expect(outcome.phase).toBe("refused");
      expect(outcome.message).toContain("did not match the npm registry's sha512 integrity");
      // Never trusts or even fetches the GitHub manifest, never runs npm, never switches anything.
      expect(requestedUrls).not.toContain(ghManifestUrl);
      expect(npmCalls).toEqual([]);
      expect(existsSync(join(outcome.journal!.stageDir, "runtime"))).toBe(false);
      for (const link of f.links) expect(readlinkSync(link)).toBe(join(f.oldDist, "bin.js"));
      expect(readFileSync(f.unit, "utf8")).toBe(f.unitText);
    } finally { f.close(); }
  });

  test("machineSystem().install itself re-checks verifiedTarball against npm dist.integrity before writing or calling npm", async () => {
    const root = mkdtempSync(join(tmpdir(), "so-attack-install-check-"));
    try {
      const runtime = join(root, "runtime");
      mkdirSync(runtime, { recursive: true });
      const npmCalls: string[][] = [];
      const machine = machineSystem(join(root, "home"), {}, {
        exec: (_cmd, args) => { npmCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
      });
      const release = {
        version: "0.7.0",
        tarball: `${REGISTRY}/toolroll/-/toolroll-0.7.0.tgz`,
        integrity: sriOf(TARBALL),
        attestations: `${REGISTRY}/-/npm/v1/attestations/toolroll@0.7.0`,
      };
      const tampered = new TextEncoder().encode("tampered-direct-bytes");

      await expect(machine.install(runtime, release, tampered)).rejects.toThrow(/does not match the registry's checksum/);
      expect(npmCalls).toEqual([]);
      expect(existsSync(join(runtime, ".verified-toolroll-0.7.0.tgz"))).toBe(false);
      expect(existsSync(join(runtime, "package.json"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("unpublished version on GitHub, downgraded npm integrity, untrusted redirect, or partial download is never installed", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghTarballUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;

    const cases: { name: string; fetch: typeof fetch; expectGithubContacted: boolean }[] = [
      {
        name: "version absent from npm packument",
        expectGithubContacted: false,
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) return new Response("Not Found", { status: 404 });
          if (url === ghTarballUrl) return new Response(Buffer.from(TARBALL), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch,
      },
      {
        name: "downgraded sha256 integrity in npm packument",
        expectGithubContacted: false,
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: {
                tarball: npmTarballUrl,
                integrity: `sha256-${createHash("sha256").update(TARBALL).digest("base64")}`,
                attestations: { url: attestUrl },
              },
            }), { status: 200 });
          }
          if (url === ghTarballUrl) return new Response(Buffer.from(TARBALL), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch,
      },
      {
        name: "GitHub redirect to untrusted origin",
        expectGithubContacted: true,
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) return new Response("lag", { status: 404 });
          if (url === ghTarballUrl) {
            return new Response(null, { status: 302, headers: { location: "https://evil.example/toolroll-0.7.0.tgz" } });
          }
          throw new Error(`should never follow untrusted redirect to ${url}`);
        }) as typeof fetch,
      },
      {
        name: "GitHub HTTP 206 partial content",
        expectGithubContacted: true,
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}`) {
            return new Response(JSON.stringify({
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) return new Response("lag", { status: 404 });
          if (url === ghTarballUrl) return new Response(Buffer.from(TARBALL.subarray(0, 8)), { status: 206 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch,
      },
    ];

    for (const one of cases) {
      const f = fixture();
      try {
        const npmCalls: string[][] = [];
        const requested: string[] = [];
        const wrappedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
          requested.push(String(input));
          return one.fetch(input, init);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: (_cmd, args) => { npmCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
          fetch: wrappedFetch,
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

        expect(outcome.ok, one.name).toBe(false);
        expect(outcome.phase, one.name).toBe("refused");
        expect(npmCalls, one.name).toEqual([]);
        expect(requested.some(u => u.includes("github.com")), one.name).toBe(one.expectGithubContacted);
        expect(requested.some(u => u.includes("evil.example")), one.name).toBe(false);
      } finally { f.close(); }
    }
  });

  test("release install gates (npm-cdn-wait --allow-github-mirror and upgrade-path installPublished) refuse tampered GitHub assets", async () => {
    const root = mkdtempSync(join(tmpdir(), "so-attack-gates-"));
    try {
      const version = "0.9.166";
      const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
      const ghUrl = githubReleaseTarballUrl(version);
      const tampered = Buffer.from("attacker-tarball-bytes");
      const downloadOut = join(root, "verified.tgz");

      // 1. scripts/npm-cdn-wait.mjs --allow-github-mirror refuses tampered GitHub asset and writes nothing.
      const logs: string[] = [];
      const code = await runCli(
        ["--package", "toolroll", "--version", version, "--allow-github-mirror", "--download", downloadOut, "--timeout-seconds", "0", "--interval-seconds", "1"],
        {
          fetchImpl: (async (url: string | URL) => {
            const target = String(url);
            if (target === `${REGISTRY}/toolroll`) {
              return new Response(JSON.stringify({
                "dist-tags": { latest: version },
                versions: { [version]: { dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL) } } },
              }), { status: 200 });
            }
            if (target === npmTarballUrl) return new Response("lag", { status: 404 });
            if (target === ghUrl) {
              return new Response(tampered, { status: 200, headers: { "content-length": String(tampered.byteLength) } });
            }
            throw new Error(`unexpected URL: ${target}`);
          }) as typeof fetch,
          now: () => 0,
          sleep: async () => {},
          log: (line: string) => logs.push(line),
        },
      );
      expect(code).toBe(1);
      expect(existsSync(downloadOut)).toBe(false);
      expect(logs.some(line => line.includes("does not match npm dist.integrity"))).toBe(true);

      // 2. scripts/upgrade-path.mjs installPublished refuses tampered GitHub mirror without caching or installing.
      const cache = join(root, "cache");
      const prefix = join(root, "prefix");
      let installedCount = 0;
      expect(() => installPublished(version, prefix, {}, {
        cache,
        integrity: () => sriOf(TARBALL),
        fetch: () => { throw new Error("npm pack E404"); },
        fetchGithub: into => {
          const at = join(into, `toolroll-${version}.tgz`);
          writeFileSync(at, tampered);
          return at;
        },
        install: () => { installedCount += 1; },
      })).toThrow(/GitHub release tarball doesn't match the registry's integrity/);
      expect(installedCount).toBe(0);
      expect(existsSync(prefix)).toBe(false);
      expect(existsSync(join(cache, `toolroll-${version}.tgz`))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
