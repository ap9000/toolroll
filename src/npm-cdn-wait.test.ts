import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { isAllowedTarballUrl, probeNpmCdn, runCli, waitForNpmCdn } from "../scripts/npm-cdn-wait.mjs";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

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
          versions: { "0.9.161": { dist: { tarball: tarballUrl } } },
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
          versions: { "0.9.161": { dist: { tarball: tarballUrl } } },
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
          versions: { "0.9.161": { dist: { tarball: tarballUrl } } },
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
});
