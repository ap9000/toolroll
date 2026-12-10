import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { isAllowedTarballUrl, probeNpmCdn, waitForNpmCdn } from "../scripts/npm-cdn-wait.mjs";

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
});
