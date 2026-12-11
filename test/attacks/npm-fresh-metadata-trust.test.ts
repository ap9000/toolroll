/**
 * Attack suite (rm-163): fresh npm metadata reads must preserve the exact trust rule
 * across both the updater (`src/release-tarball.ts`, `src/toolroll-update.ts`) and the
 * release gate (`scripts/npm-cdn-wait.mjs`):
 *   - Only exact allowlisted npm-owned HTTPS hosts (`registry.npmjs.org`, default port,
 *     no credentials, no untrusted redirects) may serve release metadata.
 *   - Untrusted hosts, spoofed subdomains, HTTP downgrades, custom ports, embedded
 *     credentials, `replicate.npmjs.com`, untrusted redirects, and untrusted `dist.tarball`
 *     or `dist.attestations` hosts are refused immediately (never falling back to normal
 *     reads or contacting GitHub).
 *   - Integrity mismatch between fresh npm `dist.integrity` and tarball bytes (npm or
 *     GitHub) is never installed or written.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fetchNpmReleaseMetadata, githubReleaseTarballUrl } from "../../src/release-tarball.js";
import { REGISTRY } from "../../src/releases.js";
import { machineSystem, type UpdateSystem } from "../../src/toolroll-update.js";
import { measureMetadataLag, probeNpmCdn, runCli } from "../../scripts/npm-cdn-wait.mjs";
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

describe("attack (rm-163): fresh npm metadata host allowlist and integrity binding", () => {
  test("attacker-controlled metadata host, subdomain spoof, HTTP downgrade, custom port, credentials, or replicate host is refused before any fetch", async () => {
    const version = "0.9.167";
    const badRegistries = [
      "https://evil.example",
      "http://registry.npmjs.org",
      "https://registry.npmjs.org:8443",
      "https://user:pass@registry.npmjs.org",
      "https://registry.npmjs.org.evil.example",
      "https://evil.registry.npmjs.org",
      "https://replicate.npmjs.com",
    ];

    for (const badRegistry of badRegistries) {
      let updaterCalls = 0;
      const upRes = await fetchNpmReleaseMetadata(version, {
        registry: badRegistry,
        fetchImpl: (async () => { updaterCalls += 1; return new Response("{}", { status: 200 }); }) as typeof fetch,
      });
      expect(upRes.ok, `updater ${badRegistry}`).toBe(false);
      if (!upRes.ok) expect(upRes.kind, `updater ${badRegistry}`).toBe("untrusted-host");
      expect(updaterCalls, `updater ${badRegistry}`).toBe(0);

      let gateCalls = 0;
      const gateRes = await probeNpmCdn({
        pkg: "toolroll",
        version,
        sha256: sha256Hex(TARBALL),
        registry: badRegistry,
        allowGithubMirror: true,
        fetchImpl: (async () => { gateCalls += 1; return new Response("{}", { status: 200 }); }) as typeof fetch,
      });
      expect(gateRes.ready, `gate ${badRegistry}`).toBe(false);
      expect(gateRes.why, `gate ${badRegistry}`).toContain("metadata URL rejected");
      expect(gateCalls, `gate ${badRegistry}`).toBe(0);

      let measureCalls = 0;
      const measRes = await measureMetadataLag({
        pkg: "toolroll",
        version,
        registry: badRegistry,
        timeoutMs: 0,
        intervalMs: 1_000,
        fetchImpl: (async () => { measureCalls += 1; return new Response("{}", { status: 200 }); }) as typeof fetch,
        log: () => {},
      });
      expect(measRes.ok, `measure ${badRegistry}`).toBe(false);
      expect(measureCalls, `measure ${badRegistry}`).toBe(0);
    }
  });

  test("untrusted redirect, spoofed response.url, untrusted dist.tarball, or untrusted attestations URL on fresh endpoint fails closed in updater", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const attackerBytes = new TextEncoder().encode("attacker-fresh-payload");
    const attackerIntegrity = sriOf(attackerBytes);

    const cases: { name: string; respond: () => Response }[] = [
      {
        name: "302 redirect from fresh endpoint to attacker host",
        respond: () => new Response(null, { status: 302, headers: { location: "https://evil.example/toolroll/0.7.0" } }),
      },
      {
        name: "response.url silently resolved to attacker host",
        respond: () => {
          const r = new Response(JSON.stringify({
            name: "toolroll",
            version,
            dist: { tarball: npmTarballUrl, integrity: attackerIntegrity, attestations: { url: attestUrl } },
          }), { status: 200 });
          Object.defineProperty(r, "url", { value: "https://evil.example/toolroll/0.7.0" });
          return r;
        },
      },
      {
        name: "fresh metadata points dist.tarball at attacker host",
        respond: () => new Response(JSON.stringify({
          name: "toolroll",
          version,
          dist: { tarball: "https://evil.example/toolroll-0.7.0.tgz", integrity: attackerIntegrity, attestations: { url: attestUrl } },
        }), { status: 200 }),
      },
      {
        name: "fresh metadata points dist.attestations at attacker host",
        respond: () => new Response(JSON.stringify({
          name: "toolroll",
          version,
          dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: "https://evil.example/attestations" } },
        }), { status: 200 }),
      },
      {
        name: "fresh metadata swaps package name",
        respond: () => new Response(JSON.stringify({
          name: "toolroll-evil",
          version,
          dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
        }), { status: 200 }),
      },
    ];

    for (const one of cases) {
      const f = fixture();
      try {
        const npmCalls: string[][] = [];
        const requested: string[] = [];
        const fakeFetch = (async (input: string | URL | Request) => {
          const url = String(input);
          requested.push(url);
          if (url === `${REGISTRY}/toolroll/${version}?_=atk-1`) return one.respond();
          if (url === `${REGISTRY}/toolroll/${version}`) {
            throw new Error(`must not fall back after untrusted/invalid fresh response (${one.name})`);
          }
          throw new Error(`unexpected URL (${one.name}): ${url}`);
        }) as typeof fetch;

        let clock = Date.parse("2026-12-11T00:00:00Z");
        const machine = machineSystem(join(f.root, "home"), {}, {
          exec: (_cmd, args) => { npmCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
          fetch: fakeFetch,
          cacheBust: () => "atk-1",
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
        expect(requested.some(u => u.includes("github.com")), one.name).toBe(false);
        expect(requested.some(u => u.includes("evil.example")), one.name).toBe(false);
        for (const link of f.links) expect(readlinkSync(link), one.name).toBe(join(f.oldDist, "bin.js"));
        expect(readFileSync(f.unit, "utf8"), one.name).toBe(f.unitText);
      } finally { f.close(); }
    }
  });

  test("fresh metadata with valid npm sha512 integrity still refuses tampered GitHub or npm bytes in both updater and release gate", async () => {
    const version = "0.7.0";
    const npmTarballUrl = `${REGISTRY}/toolroll/-/toolroll-${version}.tgz`;
    const ghUrl = githubReleaseTarballUrl(version);
    const attestUrl = `${REGISTRY}/-/npm/v1/attestations/toolroll@${version}`;
    const tampered = new TextEncoder().encode("tampered-tarball-after-fresh-meta");

    // 1. Updater refuses tampered GitHub mirror bytes even when fresh metadata succeeded.
    const f = fixture();
    try {
      const npmCalls: string[][] = [];
      let clock = Date.parse("2026-12-11T00:00:00Z");
      const machine = machineSystem(join(f.root, "home"), {}, {
        exec: (_cmd, args) => { npmCalls.push(args); return { status: 0, stdout: "", stderr: "" }; },
        cacheBust: () => "atk-2",
        fetch: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === `${REGISTRY}/toolroll/${version}?_=atk-2`) {
            return new Response(JSON.stringify({
              name: "toolroll",
              version,
              dist: { tarball: npmTarballUrl, integrity: sriOf(TARBALL), attestations: { url: attestUrl } },
            }), { status: 200 });
          }
          if (url === npmTarballUrl) return new Response("lag", { status: 404 });
          if (url === ghUrl) {
            return new Response(Buffer.from(tampered), { status: 200, headers: { "content-length": String(tampered.byteLength) } });
          }
          if (url === attestUrl) return new Response(JSON.stringify(provenance()), { status: 200 });
          throw new Error(`unexpected URL: ${url}`);
        }) as typeof fetch,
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
      expect(outcome.message).toContain("did not match the npm registry's sha512 integrity");
      expect(npmCalls).toEqual([]);
      expect(existsSync(join(outcome.journal!.stageDir, "runtime"))).toBe(false);
    } finally { f.close(); }

    // 2. Release gate (npm-cdn-wait.mjs) refuses tampered npm AND GitHub bytes when fresh metadata lists 0.9.167, writing nothing.
    const root = mkdtempSync(join(tmpdir(), "so-attack-fresh-gate-"));
    try {
      const gateVer = "0.9.167";
      const gateNpmUrl = `${REGISTRY}/toolroll/-/toolroll-${gateVer}.tgz`;
      const gateGhUrl = githubReleaseTarballUrl(gateVer);
      const outPath = join(root, "verified.tgz");
      const outMeta = join(root, "github-output.txt");
      const logs: string[] = [];

      const code = await runCli(
        [
          "--package", "toolroll",
          "--version", gateVer,
          "--sha256", sha256Hex(TARBALL),
          "--allow-github-mirror",
          "--download", outPath,
          "--output", outMeta,
          "--timeout-seconds", "0",
          "--interval-seconds", "1",
        ],
        {
          cacheBust: () => "atk-3",
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            if (url === `${REGISTRY}/toolroll/${gateVer}?_=atk-3`) {
              return new Response(JSON.stringify({
                name: "toolroll",
                version: gateVer,
                dist: { tarball: gateNpmUrl, integrity: sriOf(TARBALL) },
              }), { status: 200 });
            }
            if (url === gateNpmUrl) return new Response("lag", { status: 404 });
            if (url === gateGhUrl) {
              return new Response(Buffer.from(tampered), { status: 200, headers: { "content-length": String(tampered.byteLength) } });
            }
            throw new Error(`unexpected URL: ${url}`);
          }) as typeof fetch,
          now: () => 0,
          sleep: async () => {},
          log: (line: string) => logs.push(line),
        },
      );
      expect(code).toBe(1);
      expect(existsSync(outPath)).toBe(false);
      expect(existsSync(outMeta)).toBe(false);
      expect(logs.some(line => line.includes("does not match npm dist.integrity"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
