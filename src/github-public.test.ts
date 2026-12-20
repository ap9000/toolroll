import { beforeEach, describe, expect, test } from "vitest";
import { LEAD_TOOL_RESULT_CAP_BYTES } from "./converse.js";
import {
  clearGitHubPublicCache,
  GITHUB_CACHE_TTL_MS,
  GITHUB_UNTRUSTED_NOTICE,
  readPublicGitHub,
  validateGitHubReadInput,
} from "./github-public.js";
import { readableFrom, type PublicHttpsTransport } from "./web-research.js";

const PUBLIC_LOOKUP = async () => ["140.82.114.6"];
const T0 = new Date("2026-12-20T12:00:00Z");

type RecordedRequest = { url: URL; headers: Record<string, string> };

function makeFakeGitHub(
  handler: (req: RecordedRequest) => { status?: number; headers?: Record<string, string>; body: unknown },
): { transport: PublicHttpsTransport; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const transport: PublicHttpsTransport = async req => {
    const rec = { url: req.url, headers: { ...req.headers } };
    requests.push(rec);
    const out = handler(rec);
    const raw = typeof out.body === "string" ? out.body : JSON.stringify(out.body);
    return {
      statusCode: out.status ?? 200,
      headers: { "content-type": "application/json", ...out.headers },
      body: readableFrom(raw),
      destroy: () => {},
    };
  };
  return { transport, requests };
}

describe("github-public validation", () => {
  test("accepts valid owner/repo and rejects malformed names, traversal, missing required args, or secrets", () => {
    expect(validateGitHubReadInput({ repo: "nodejs/node", what: "commits" })).toMatchObject({
      ok: true,
      input: { owner: "nodejs", name: "node", repo: "nodejs/node", what: "commits", page: 1 },
    });
    expect(validateGitHubReadInput({ repo: "not-a-repo", what: "commits" })).toMatchObject({ ok: false });
    expect(validateGitHubReadInput({ repo: "../etc", what: "commits" })).toMatchObject({ ok: false });
    expect(validateGitHubReadInput({ repo: "nodejs/node", what: "file" })).toMatchObject({ ok: false });
    expect(validateGitHubReadInput({ repo: "nodejs/node", what: "file", path: "../secret" })).toMatchObject({ ok: false });
    expect(validateGitHubReadInput({ repo: "nodejs/node", what: "search" })).toMatchObject({ ok: false });
    expect(
      validateGitHubReadInput({ repo: "nodejs/node", what: "search", query: `token ghp_${"A1b2".repeat(9)}` }),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/secret|password/i) });
    expect(
      validateGitHubReadInput({ repo: "nodejs/node", what: "file", path: `sk-ant-api03-${"A1b2".repeat(12)}` }),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/secret|password/i) });
  });
});

describe("readPublicGitHub across all modes, auth-free policy, cache, rate limits, and privacy", () => {
  beforeEach(() => {
    clearGitHubPublicCache();
  });

  test("never sends credentials or cookies even when GITHUB_TOKEN/GH_TOKEN are in process.env", async () => {
    const prevGh = process.env["GH_TOKEN"];
    const prevGithub = process.env["GITHUB_TOKEN"];
    process.env["GH_TOKEN"] = "ghp_shouldNeverBeSent12345678901234567890";
    process.env["GITHUB_TOKEN"] = "ghp_alsoNeverSent12345678901234567890123";
    try {
      const fake = makeFakeGitHub(() => ({
        body: [
          {
            sha: "0123456789abcdef0123456789abcdef01234567",
            html_url: "https://github.com/octo/demo/commit/0123456789abcdef0123456789abcdef01234567",
            commit: { message: "Fix parser\n\nDetails", author: { name: "Octo", date: "2026-12-19T10:00:00Z" } },
            author: { login: "octocat" },
          },
        ],
      }));
      const res = await readPublicGitHub(
        { repo: "octo/demo", what: "commits", ref: "main", path: "src/index.ts" },
        { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => T0 },
      );
      expect(res.ok).toBe(true);
      expect(fake.requests).toHaveLength(1);
      const sent = fake.requests[0]!;
      expect(sent.url.origin).toBe("https://api.github.com");
      expect(sent.url.pathname).toBe("/repos/octo/demo/commits");
      expect(sent.url.searchParams.get("sha")).toBe("main");
      expect(sent.url.searchParams.get("path")).toBe("src/index.ts");
      expect(sent.headers).not.toHaveProperty("authorization");
      expect(sent.headers).not.toHaveProperty("cookie");
      expect(JSON.stringify(sent.headers)).not.toContain("shouldNeverBeSent");
      if (res.ok) {
        expect(res.data.notice).toBe(GITHUB_UNTRUSTED_NOTICE);
        expect(res.data.items).toEqual([
          {
            sha: "0123456789ab",
            date: "2026-12-19T10:00:00Z",
            author: expect.stringContaining("octocat"),
            message: expect.stringContaining("Fix parser"),
            url: "https://github.com/octo/demo/commit/0123456789ab",
          },
        ]);
      }
    } finally {
      if (prevGh === undefined) delete process.env["GH_TOKEN"];
      else process.env["GH_TOKEN"] = prevGh;
      if (prevGithub === undefined) delete process.env["GITHUB_TOKEN"];
      else process.env["GITHUB_TOKEN"] = prevGithub;
    }
  });

  test("supports releases, pulls, issues (filtering out PRs), readme, file, directory, and search", async () => {
    const secret = `ghp_${"Z9y8".repeat(9)}`;
    const fake = makeFakeGitHub(({ url }) => {
      if (url.pathname.endsWith("/releases")) {
        return {
          body: [
            {
              tag_name: "v2.0.0",
              name: "Release 2.0",
              published_at: "2026-12-01T00:00:00Z",
              prerelease: false,
              body: `Changelog\nLeak ${secret}`,
              html_url: "https://github.com/octo/demo/releases/tag/v2.0.0",
            },
          ],
        };
      }
      if (url.pathname.endsWith("/pulls")) {
        return {
          body: [
            {
              number: 12,
              state: "closed",
              merged_at: "2026-12-18T00:00:00Z",
              title: "Add streaming",
              user: { login: "alice" },
              updated_at: "2026-12-18T00:00:00Z",
              head: { ref: "feat/stream" },
              base: { ref: "main" },
              html_url: "https://github.com/octo/demo/pull/12",
            },
          ],
        };
      }
      if (url.pathname === "/search/issues") {
        return {
          body: {
            total_count: 1,
            items: [
              {
                number: 7,
                state: "open",
                title: "Crash on empty input",
                user: { login: "bob" },
                updated_at: "2026-12-17T00:00:00Z",
                html_url: "https://github.com/octo/demo/issues/7",
              },
            ],
          },
        };
      }
      if (url.pathname.endsWith("/issues")) {
        return {
          body: [
            { number: 12, state: "closed", title: "PR disguised as issue", pull_request: {}, user: { login: "alice" } },
            {
              number: 7,
              state: "open",
              title: "Crash on empty input",
              user: { login: "bob" },
              labels: [{ name: "bug" }],
              comments: 3,
              updated_at: "2026-12-17T00:00:00Z",
              html_url: "https://github.com/octo/demo/issues/7",
            },
          ],
        };
      }
      if (url.pathname.endsWith("/readme")) {
        return {
          body: {
            path: "README.md",
            size: 32,
            encoding: "base64",
            content: Buffer.from(`# Demo\nToken: ${secret}\n`, "utf8").toString("base64"),
            html_url: "https://github.com/octo/demo/blob/main/README.md",
          },
        };
      }
      if (url.pathname.endsWith("/contents/src")) {
        return {
          body: [
            { name: "index.ts", type: "file", path: "src/index.ts", size: 120 },
            { name: "util", type: "dir", path: "src/util", size: 0 },
          ],
        };
      }
      if (url.pathname.endsWith("/contents/src/index.ts")) {
        return {
          body: {
            path: "src/index.ts",
            size: 24,
            encoding: "base64",
            content: Buffer.from("export const ok = true;\n", "utf8").toString("base64"),
            html_url: "https://github.com/octo/demo/blob/main/src/index.ts",
          },
        };
      }
      return { status: 404, body: { message: "Not Found" } };
    });

    const opts = { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => T0 };

    const rel = await readPublicGitHub({ repo: "octo/demo", what: "releases" }, opts);
    expect(rel.ok).toBe(true);
    if (rel.ok) {
      expect(JSON.stringify(rel.data)).not.toContain(secret);
      expect(JSON.stringify(rel.data)).toContain("[redacted:");
      expect(rel.data.items?.[0]?.["tag"]).toContain("v2.0.0");
    }

    const pulls = await readPublicGitHub({ repo: "octo/demo", what: "pulls" }, opts);
    expect(pulls.ok && pulls.data.items?.[0]).toMatchObject({ number: 12, state: "merged" });

    const issues = await readPublicGitHub({ repo: "octo/demo", what: "issues" }, opts);
    expect(issues.ok && issues.data.items).toHaveLength(1);
    expect(issues.ok && issues.data.items?.[0]).toMatchObject({ number: 7, comments: 3 });

    const readme = await readPublicGitHub({ repo: "octo/demo", what: "readme" }, opts);
    expect(readme.ok).toBe(true);
    if (readme.ok) {
      expect(readme.data.content).toContain("# Demo");
      expect(readme.data.content).not.toContain(secret);
      expect(readme.data.content).toContain("[redacted:");
    }

    const dirList = await readPublicGitHub({ repo: "octo/demo", what: "file", path: "src" }, opts);
    expect(dirList.ok && dirList.data.items).toHaveLength(2);

    const file = await readPublicGitHub({ repo: "octo/demo", what: "file", path: "src/index.ts" }, opts);
    expect(file.ok && file.data.content).toContain("export const ok = true;");

    const search = await readPublicGitHub({ repo: "octo/demo", what: "search", query: "empty input" }, opts);
    expect(search.ok && search.data.totalCount).toBe(1);
    expect(search.ok && search.data.items?.[0]).toMatchObject({ number: 7, kind: "issue" });
  });

  test("private or missing repository reads 'not found', and rate limit explains reset time clearly", async () => {
    for (const status of [404, 401, 403]) {
      const fake = makeFakeGitHub(() => ({ status, body: { message: "Not Found" } }));
      const res = await readPublicGitHub(
        { repo: "secret-org/private-repo", what: "commits" },
        { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => T0 },
      );
      expect(res, `HTTP ${status}`).toEqual({
        ok: false,
        notFound: true,
        message: "Not found: secret-org/private-repo does not exist or is private.",
      });
    }

    const resetAt = Math.floor((T0.getTime() + 18 * 60_000) / 1000);
    const limited = makeFakeGitHub(() => ({
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) },
      body: { message: "API rate limit exceeded" },
    }));
    const rlRes = await readPublicGitHub(
      { repo: "octo/demo", what: "releases" },
      { lookup: PUBLIC_LOOKUP, transport: limited.transport, clock: () => T0 },
    );
    expect(rlRes).toMatchObject({
      ok: false,
      rateLimited: true,
      message: expect.stringMatching(/hourly limit.*18 minutes/i),
    });

    const tooMany = makeFakeGitHub(() => ({
      status: 429,
      headers: { "retry-after": "120" },
      body: { message: "Secondary rate limit" },
    }));
    const rl429 = await readPublicGitHub(
      { repo: "octo/demo", what: "issues" },
      { lookup: PUBLIC_LOOKUP, transport: tooMany.transport, clock: () => T0 },
    );
    expect(rl429).toMatchObject({
      ok: false,
      rateLimited: true,
      message: expect.stringMatching(/rate limit.*2 minutes/i),
    });
  });

  test("caches public responses briefly (60s TTL) and caps large lists under LEAD_TOOL_RESULT_CAP_BYTES", async () => {
    let nowMs = T0.getTime();
    const fake = makeFakeGitHub(() => ({
      body: Array.from({ length: 15 }, (_, i) => ({
        tag_name: `v1.0.${i}`,
        name: `Release ${i}`,
        published_at: "2026-12-01T00:00:00Z",
        prerelease: false,
        body: "Detail line ".repeat(120),
        html_url: `https://github.com/octo/big/releases/tag/v1.0.${i}`,
      })),
    }));

    const first = await readPublicGitHub(
      { repo: "octo/big", what: "releases" },
      { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => new Date(nowMs) },
    );
    expect(first.ok).toBe(true);
    expect(fake.requests).toHaveLength(1);
    if (first.ok) {
      expect(first.data.cached).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(first.data), "utf8")).toBeLessThan(LEAD_TOOL_RESULT_CAP_BYTES);
    }

    // Second call within TTL hits cache without calling transport.
    nowMs += GITHUB_CACHE_TTL_MS - 1_000;
    const second = await readPublicGitHub(
      { repo: "octo/big", what: "releases" },
      { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => new Date(nowMs) },
    );
    expect(second.ok && second.data.cached).toBe(true);
    expect(fake.requests).toHaveLength(1);

    // After TTL expires, fetches fresh data.
    nowMs += 2_000;
    const third = await readPublicGitHub(
      { repo: "octo/big", what: "releases" },
      { lookup: PUBLIC_LOOKUP, transport: fake.transport, clock: () => new Date(nowMs) },
    );
    expect(third.ok && third.data.cached).toBe(false);
    expect(fake.requests).toHaveLength(2);
  });

  test("bounds stalled DNS lookups by the Stop signal and remaining timeout without calling transport", async () => {
    let transportCalls = 0;
    const neverLookup = () => new Promise<readonly string[]>(() => {});
    const transport: PublicHttpsTransport = async () => {
      transportCalls += 1;
      return { statusCode: 200, headers: { "content-type": "application/json" }, body: readableFrom("[]"), destroy: () => {} };
    };

    // 1. Stop signal settles a stalled DNS lookup promptly.
    const stop = new AbortController();
    let lookupStarted = () => {};
    const started = new Promise<void>(resolve => { lookupStarted = resolve; });
    const stoppedRead = readPublicGitHub(
      { repo: "octo/stalled", what: "commits" },
      {
        lookup: () => { lookupStarted(); return neverLookup(); },
        transport,
        signal: stop.signal,
        timeoutMs: 10_000,
      },
    );
    await started;
    stop.abort();
    const stopRace = await Promise.race([
      stoppedRead,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 500).unref(); }), // guard: bound cancellation wait
    ]);
    expect(stopRace).not.toBe("hung");
    expect(stopRace).toMatchObject({ ok: false });

    // 2. Remaining timeout settles a stalled DNS lookup promptly.
    const timeoutRead = readPublicGitHub(
      { repo: "octo/stalled-timeout", what: "commits" },
      {
        lookup: neverLookup,
        transport,
        timeoutMs: 500,
      },
    );
    const timeoutRace = await Promise.race([
      timeoutRead,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 1500).unref(); }), // guard: bound DNS timeout ceiling
    ]);
    expect(timeoutRace).not.toBe("hung");
    expect(timeoutRace).toMatchObject({ ok: false, message: expect.stringMatching(/timed out/i) });

    // 3. Revoked access wording names access/reply, never "turned off".
    const revoked = await readPublicGitHub(
      { repo: "octo/revoked", what: "commits" },
      { lookup: PUBLIC_LOOKUP, transport, stillAllowed: () => false },
    );
    expect(revoked).toMatchObject({ ok: false, revoked: true });
    if (!revoked.ok) {
      expect(revoked.message.toLowerCase()).not.toContain("turned off");
      expect(revoked.message).toMatch(/access|ended/i);
    }
    expect(transportCalls).toBe(0);
  });
});
