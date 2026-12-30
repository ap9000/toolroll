import childProcess from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { CommandRunner } from "./claude-print.js";
import { LEAD_TOOL_RESULT_CAP_BYTES } from "./converse.js";
import { claudeAccessToken } from "./invoke.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import { pauseForAuth } from "./provider-auth.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { startScoutProxy } from "./scout-net.js";
import { openStore, type Store } from "./store.js";
import { LEAD_NATIVE_TOOLS_OFF } from "./subscription-chat.js";
import {
  buildWebSearcherFence,
  CLAUDE_WEB_SEARCH_ARGS,
  CODEX_WEB_SEARCH_ARGS,
  EXCLUDED_WEB_SEARCHERS,
  extractReadableText,
  extractSourceUrls,
  fetchPublicHttps,
  programFolder,
  readableFrom,
  readWebPage,
  resolvePublicHttpsTarget,
  searchWeb,
  selectWebSearchers,
  validatePublicHttpsUrl,
  validateSearchQuestion,
  WEB_PAGE_UNTRUSTED_NOTICE,
  WEB_SEARCH_UNTRUSTED_NOTICE,
  WEB_SEARCHER_ORDER,
  type PublicHttpsTransport,
  wrapUntrustedText,
} from "./web-research.js";

const T0 = new Date("2026-12-20T12:00:00Z");
const PUBLIC_LOOKUP = async () => ["93.184.216.34"];

function makeStore(): { store: Store; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "so-web-research-test-"));
  const store = openStore(join(dir, "orders.db"));
  const added = addApprover(store, "alex", T0);
  if (!added.ok) throw new Error(added.reason);
  return { store, dir };
}

function claudeStreamOk(text: string, tokensIn = 120, tokensOut = 45): string {
  return [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6", apiKeySource: "none" }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: text,
      usage: { input_tokens: tokensIn, output_tokens: tokensOut },
    }),
  ].join("\n");
}

function codexJsonOk(text: string, tokensIn = 80, tokensOut = 35): string {
  return [
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: tokensIn, output_tokens: tokensOut } }),
  ].join("\n");
}

type CommandResult = Awaited<ReturnType<CommandRunner>>;
function okResult(stdout: string, overrides: Partial<CommandResult> = {}): CommandResult {
  return {
    code: 0,
    signal: null,
    stdout,
    stderr: "",
    timedOut: false,
    notFound: false,
    ...overrides,
  };
}

describe("web-research validation and public page reading", () => {
  test("validateSearchQuestion accepts plain questions and refuses secrets or control chars", () => {
    expect(validateSearchQuestion("  What is the current Node.js LTS version?  ")).toEqual({
      ok: true,
      question: "What is the current Node.js LTS version?",
    });
    expect(validateSearchQuestion("")).toMatchObject({ ok: false });
    expect(validateSearchQuestion("a".repeat(601))).toMatchObject({ ok: false });
    expect(validateSearchQuestion("hello\u0000world")).toMatchObject({ ok: false });
    expect(validateSearchQuestion(`lookup key sk-ant-api03-${"a1B2".repeat(12)}`)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/secret|password/i),
    });
  });

  test("validatePublicHttpsUrl enforces https:// only, no credentials, no secrets", () => {
    expect(validatePublicHttpsUrl("https://nodejs.org/en/about")).toMatchObject({ ok: true });
    expect(validatePublicHttpsUrl("http://nodejs.org/en/about")).toMatchObject({ ok: false });
    expect(validatePublicHttpsUrl("file:///etc/passwd")).toMatchObject({ ok: false });
    expect(validatePublicHttpsUrl("https://user:pass@example.com/")).toMatchObject({ ok: false });
    expect(validatePublicHttpsUrl(`https://example.com/?token=ghp_${"A1b2".repeat(9)}`)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/secret|password/i),
    });
  });

  test("resolvePublicHttpsTarget blocks private, loopback, link-local, and mixed DNS", async () => {
    expect(await resolvePublicHttpsTarget(new URL("https://example.com"), async () => ["93.184.216.34"])).toMatchObject({
      ok: true,
      addresses: ["93.184.216.34"],
    });
    for (const ip of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.1.5", "::1", "::ffff:127.0.0.1", "fc00::1"]) {
      expect(await resolvePublicHttpsTarget(new URL("https://evil.example"), async () => [ip]), ip).toMatchObject({ ok: false });
    }
    expect(await resolvePublicHttpsTarget(new URL("https://mixed.example"), async () => ["93.184.216.34", "10.0.0.2"])).toMatchObject({
      ok: false,
    });
  });

  test("a minified JSON answer is read one field per line, so one odd field doesn't black out the rest", () => {
    const raw = JSON.stringify({ name: "vitest", version: "5.1.2", homepage: "https://vitest.dev", author: "Vitest team <team@vitest.dev>", bugs: { url: "https://github.com/vitest-dev/vitest/issues" } });
    const { text } = extractReadableText(raw, "application/json");
    expect(text.split("\n").length).toBeGreaterThan(3);
    const wrapped = wrapUntrustedText(text);
    expect(wrapped.text).toContain("5.1.2");
    expect(wrapped.redacted).toBe(false);
    const secret = JSON.stringify({ version: "1.0.0", token: `ghp_${"aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"}` });
    const checked = wrapUntrustedText(extractReadableText(secret, "application/json").text);
    expect(checked.text).toContain("1.0.0");
    expect(checked.text).not.toContain("ghp_");    // Deep nesting is laid out without indent, so it can't grow past the page's own size several times over.
    const deep = "[".repeat(20_000) + "]".repeat(20_000);
    expect(extractReadableText(deep, "application/json").text.length).toBeLessThanOrEqual(deep.length * 3);
  });
  test("readWebPage converts HTML to fenced readable text, strips scripts, redacts secrets, and strips auth/cookie headers", async () => {
    const seenHeaders: Record<string, string>[] = [];
    const secret = `sk-ant-api03-${"X9y8".repeat(12)}`;
    const html = `<!doctype html><html><head><title>Release &amp; Notes</title><style>body{color:red}</style></head>
      <body><script>alert("x")</script><h1>Node 22</h1><p>Safe text here.</p><p>Leaked ${secret}</p></body></html>`;

    const transport: PublicHttpsTransport = async req => {
      seenHeaders.push(req.headers);
      return {
        statusCode: 200,
        headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "sid=secret; HttpOnly" },
        body: readableFrom(html),
        destroy: () => {},
      };
    };

    const res = await readWebPage("https://example.com/notes", {
      lookup: PUBLIC_LOOKUP,
      transport,
      headers: { Cookie: "session=abc", Authorization: "Bearer supersecret", "Proxy-Authorization": "Basic xyz" },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(seenHeaders[0]).not.toHaveProperty("cookie");
    expect(seenHeaders[0]).not.toHaveProperty("authorization");
    expect(seenHeaders[0]).not.toHaveProperty("proxy-authorization");
    expect(res.title).toContain("Release & Notes");
    expect(res.text).toContain("Node 22");
    expect(res.text).toContain("Safe text here.");
    expect(res.text).not.toContain("alert(");
    expect(res.text).not.toContain(secret);
    expect(res.text).toContain("[redacted:");
    expect(res.notice).toBe(WEB_PAGE_UNTRUSTED_NOTICE);
    expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThan(LEAD_TOOL_RESULT_CAP_BYTES);
  });

  test("readWebPage handles gzip decompression, byte cap, redirects, and refuses non-text/binary", async () => {
    // 1. Gzip + byte cap truncation.
    const bigPlain = "hello world line\n".repeat(4_000);
    const gz = gzipSync(Buffer.from(bigPlain, "utf8"));
    const gzRes = await readWebPage("https://example.com/big.txt", {
      lookup: PUBLIC_LOOKUP,
      maxBytes: 2_048,
      transport: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/plain", "content-encoding": "gzip" },
        body: readableFrom(gz),
        destroy: () => {},
      }),
    });
    expect(gzRes.ok).toBe(true);
    if (gzRes.ok) {
      expect(gzRes.truncated).toBe(true);
      expect(gzRes.text).toContain("hello world line");
    }

    // 2. Public https redirect succeeds and updates finalUrl.
    let hops = 0;
    const redirRes = await readWebPage("https://example.com/old", {
      lookup: PUBLIC_LOOKUP,
      transport: async req => {
        hops += 1;
        if (req.url.pathname === "/old") {
          return {
            statusCode: 302,
            headers: { location: "https://docs.example.com/new" },
            body: readableFrom(""),
            destroy: () => {},
          };
        }
        return {
          statusCode: 200,
          headers: { "content-type": "text/plain" },
          body: readableFrom("Arrived at docs."),
          destroy: () => {},
        };
      },
    });
    expect(hops).toBe(2);
    expect(redirRes).toMatchObject({ ok: true, url: "https://example.com/old", finalUrl: "https://docs.example.com/new" });

    // 3. Too many redirects refused.
    const loopRes = await fetchPublicHttps("https://example.com/loop", {
      lookup: PUBLIC_LOOKUP,
      maxRedirects: 2,
      transport: async () => ({
        statusCode: 302,
        headers: { location: "https://example.com/loop" },
        body: readableFrom(""),
        destroy: () => {},
      }),
    });
    expect(loopRes).toMatchObject({ ok: false, message: expect.stringMatching(/too many redirects/i) });

    // 4. Non-text MIME refused.
    const pdfRes = await readWebPage("https://example.com/doc.pdf", {
      lookup: PUBLIC_LOOKUP,
      transport: async () => ({
        statusCode: 200,
        headers: { "content-type": "application/pdf" },
        body: readableFrom("%PDF-1.7"),
        destroy: () => {},
      }),
    });
    expect(pdfRes).toMatchObject({ ok: false, message: expect.stringMatching(/only text/i) });

    // 5. Binary null bytes refused even with text/plain header.
    const binRes = await readWebPage("https://example.com/fake.txt", {
      lookup: PUBLIC_LOOKUP,
      transport: async () => ({
        statusCode: 200,
        headers: { "content-type": "text/plain" },
        body: readableFrom(Buffer.from([0x68, 0x69, 0x00, 0x62])),
        destroy: () => {},
      }),
    });
    expect(binRes).toMatchObject({ ok: false, message: expect.stringMatching(/binary/i) });
  });

  test("extractReadableText and extractSourceUrls sanitize properly", () => {
    const extracted = extractReadableText("<html><head><title>A &lt;b&gt;</title></head><body><p>Hi</p></body></html>", "text/html");
    expect(extracted).toEqual({ title: "A <b>", text: "Hi" });

    const urls = extractSourceUrls(
      "See https://nodejs.org/en/about, https://127.0.0.1/admin, https://localhost/secret, and https://example.com/docs.",
    );
    expect(urls).toEqual(["https://nodejs.org/en/about", "https://example.com/docs"]);
  });

  test("readWebPage bounds stalled DNS lookups (initial and redirect) by Stop signal and timeout", async () => {
    let transportCalls = 0;
    const transport: PublicHttpsTransport = async () => {
      transportCalls += 1;
      return { statusCode: 200, headers: { "content-type": "text/plain" }, body: readableFrom("ok"), destroy: () => {} };
    };

    // 1. Stop signal settles stalled initial DNS lookup immediately.
    const stop = new AbortController();
    let lookupEntered = () => {};
    const entered = new Promise<void>(resolve => { lookupEntered = resolve; });
    const stoppedPage = readWebPage("https://stalled.example/doc", {
      lookup: () => { lookupEntered(); return new Promise<readonly string[]>(() => {}); },
      transport,
      signal: stop.signal,
      timeoutMs: 10_000,
    });
    await entered;
    stop.abort();
    const stopOut = await Promise.race([
      stoppedPage,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 500).unref(); }), // guard: bound cancellation wait
    ]);
    expect(stopOut).not.toBe("hung");
    expect(stopOut).toMatchObject({ ok: false });
    expect(transportCalls).toBe(0);

    // 2. Timeout settles stalled initial DNS lookup without calling transport.
    const timedOutPage = readWebPage("https://stalled-timeout.example/doc", {
      lookup: () => new Promise<readonly string[]>(() => {}),
      transport,
      timeoutMs: 500,
    });
    const timeoutOut = await Promise.race([
      timedOutPage,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 1500).unref(); }), // guard: bound DNS timeout ceiling
    ]);
    expect(timeoutOut).not.toBe("hung");
    expect(timeoutOut).toMatchObject({ ok: false, message: expect.stringMatching(/timed out/i) });
    expect(transportCalls).toBe(0);

    // 3. Stalled DNS on a redirect hop settles on Stop signal without hitting the second host.
    const redirStop = new AbortController();
    let secondHopLookup = () => {};
    const secondEntered = new Promise<void>(resolve => { secondHopLookup = resolve; });
    const redirRead = readWebPage("https://hop0.example/start", {
      lookup: host => {
        if (host === "hop0.example") return Promise.resolve(["93.184.216.34"]);
        secondHopLookup();
        return new Promise<readonly string[]>(() => {});
      },
      transport: async req => {
        if (req.url.hostname === "hop0.example") {
          return { statusCode: 302, headers: { location: "https://hop1.example/next" }, body: readableFrom(""), destroy: () => {} };
        }
        transportCalls += 1;
        return { statusCode: 200, headers: { "content-type": "text/plain" }, body: readableFrom("nope"), destroy: () => {} };
      },
      signal: redirStop.signal,
      timeoutMs: 10_000,
    });
    await secondEntered;
    redirStop.abort();
    const redirOut = await Promise.race([
      redirRead,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 500).unref(); }), // guard: bound redirect DNS cancellation wait
    ]);
    expect(redirOut).not.toBe("hung");
    expect(redirOut).toMatchObject({ ok: false });
    expect(transportCalls).toBe(0);
  });
});

describe("isolated searchWeb searcher selection, flags, isolation, timeout, and usage accounting", () => {
  let store: Store;
  let dir: string;
  let fakeHome: string;
  let fakeCodexSource: string;

  beforeEach(() => {
    ({ store, dir } = makeStore());
    fakeHome = join(dir, "home");
    fakeCodexSource = join(dir, "codex-home");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeCodexSource, { recursive: true });
    writeFileSync(join(fakeCodexSource, "auth.json"), JSON.stringify({ token: "fake-codex-signin" }), { mode: 0o600 });
  });

  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("searcher order is Claude then Codex, and Gemini (agy) is explicitly excluded", () => {
    expect(WEB_SEARCHER_ORDER).toEqual(["claude", "codex"]);
    expect(EXCLUDED_WEB_SEARCHERS.gemini).toMatch(/agy/i);

    // Proven Codex flags derive from LEAD_NATIVE_TOOLS_OFF.codex with live web_search + isolation flags.
    expect(CODEX_WEB_SEARCH_ARGS).toContain('web_search="live"');
    expect(CODEX_WEB_SEARCH_ARGS).not.toContain('web_search="disabled"');
    for (const flag of ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check", "-s", "read-only"]) {
      expect(CODEX_WEB_SEARCH_ARGS).toContain(flag);
    }
    for (const flag of LEAD_NATIVE_TOOLS_OFF.codex) {
      if (flag === 'web_search="disabled"') continue;
      expect(CODEX_WEB_SEARCH_ARGS).toContain(flag);
    }
  });

  test("runs ONE guarded Claude searcher with exact proven flags, empty private dir, proxy env, fence, and usage row", async () => {
    const calls: { command: string; args: readonly string[]; opts: Parameters<CommandRunner>[2] }[] = [];
    let observedScratchDir = "";

    const runner: CommandRunner = async (command, args, opts) => {
      calls.push({ command, args, opts });
      observedScratchDir = opts?.cwd ?? "";
      expect(existsSync(observedScratchDir)).toBe(true);
      return okResult(claudeStreamOk("Node 22 is Active LTS. Source: https://nodejs.org/en/about/previous-releases", 210, 64));
    };

    const res = await searchWeb(
      store,
      { question: "What is the current Node.js LTS?", approver: "alex", turn: 42, repos: [join(dir, "my-repo")], now: T0 },
      {
        runner,
        locate: bin => (bin === "claude" ? "/usr/local/bin/claude" : bin === "codex" ? "/usr/local/bin/codex" : null),
        claudeToken: () => "test-access-token",
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
      },
    );

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.command).toBe("/usr/local/bin/claude");
    for (const flag of CLAUDE_WEB_SEARCH_ARGS) {
      expect(call.args).toContain(flag);
    }
    expect(call.opts?.processGroup).toBe(true);
    expect(call.opts?.confinement).toBe("required");
    expect(call.opts?.fenceGrants?.network).toEqual({ mode: "open" });
    expect(call.opts?.fence).toContain(fakeHome);
    expect(call.opts?.fence).toContain(join(dir, "my-repo"));
    expect(call.opts?.env?.["HTTPS_PROXY"]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(call.opts?.env?.["HTTP_PROXY"]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(call.opts?.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("test-access-token");
    expect(JSON.stringify(call.args)).not.toContain("test-access-token");
    for (const envName of [...ALL_CREDENTIAL_ENV, "NO_PROXY", "no_proxy", "CLAUDE_CONFIG_DIR"]) {
      if (envName === "CLAUDE_CODE_OAUTH_TOKEN") expect(call.opts?.omitEnv).not.toContain(envName);
      else expect(call.opts?.omitEnv).toContain(envName);
    }
    // Scratch directory was cleaned up after completion.
    expect(existsSync(observedScratchDir)).toBe(false);

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.searcher).toBe("claude");
      expect(res.partial).toBe(false);
      expect(res.timedOut).toBe(false);
      expect(res.answer).toContain("Node 22 is Active LTS.");
      expect(res.sources).toEqual(["https://nodejs.org/en/about/previous-releases"]);
      expect(res.notice).toBe(WEB_SEARCH_UNTRUSTED_NOTICE);
    }

    // Usage row recorded in chat_turn with kind='web-search'.
    const rows = store.handle.prepare("SELECT provider, state, kind, mate_turn, tokens_in, tokens_out, settled_microusd FROM chat_turn").all();
    expect(rows).toEqual([
      {
        provider: "claude-subscription",
        state: "answered",
        kind: "web-search",
        mate_turn: 42,
        tokens_in: 210,
        tokens_out: 64,
        settled_microusd: 0,
      },
    ]);
  });

  test("skips Claude when missing, signed out, or at a plan limit and falls back to Codex with isolated CODEX_HOME", async () => {
    // Pause Claude for auth so selectWebSearchers skips it.
    pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: 1, taskRef: 1, now: T0 });
    const selected = selectWebSearchers(store, {
      now: T0,
      locate: bin => (bin === "claude" || bin === "codex" ? `/usr/local/bin/${bin}` : null),
    });
    expect(selected.eligible).toEqual(["codex"]);
    expect(selected.skipped).toEqual([{ provider: "claude", reason: "signed out" }]);

    const calls: { command: string; args: readonly string[]; opts: Parameters<CommandRunner>[2] }[] = [];
    let observedCodexHome = "";
    const runner: CommandRunner = async (command, args, opts) => {
      calls.push({ command, args, opts });
      observedCodexHome = opts?.env?.["CODEX_HOME"] ?? "";
      expect(observedCodexHome).not.toBe(fakeCodexSource);
      expect(existsSync(join(observedCodexHome, "auth.json"))).toBe(true);
      expect(opts?.stdin).toContain("What is SQLite WAL mode?");
      return okResult(codexJsonOk("WAL allows concurrent readers. https://sqlite.org/wal.html", 95, 30));
    };

    const res = await searchWeb(
      store,
      { question: "What is SQLite WAL mode?", approver: "alex", now: T0 },
      {
        runner,
        locate: bin => (bin === "claude" || bin === "codex" ? `/usr/local/bin/${bin}` : null),
        codexHomeSource: () => fakeCodexSource,
        claudeToken: () => "test-access-token",
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("/usr/local/bin/codex");
    expect(calls[0]!.args).toEqual(CODEX_WEB_SEARCH_ARGS);
    expect(existsSync(observedCodexHome)).toBe(false);
    expect(res).toMatchObject({
      ok: true,
      searcher: "codex",
      sources: ["https://sqlite.org/wal.html"],
    });
  });

  test("skips providers marked unavailable or at plan limit in store, and falls back at runtime on signed-out/rate-limit", async () => {
    register(store, { name: "w1", host: "mac", capacity: 1, repos: [join(dir, "r1")], now: T0 });
    store.recordProviderReadiness("w1", [{ provider: "claude", state: "unavailable", reason: "not logged in", probe: "identity" }], T0);
    store.recordProviderLimits({
      provider: "codex",
      plan: "pro",
      windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: "2026-12-20T18:00:00Z", reached: true }],
      partial: false,
      billing: "subscription",
    }, T0);
    const none = selectWebSearchers(store, { now: T0, locate: bin => `/bin/${bin}` });
    expect(none.eligible).toEqual([]);
    expect(none.skipped).toEqual([
      { provider: "claude", reason: "signed out" },
      { provider: "codex", reason: "at plan limit" },
    ]);

    // Fresh store: Claude hits runtime rate limit -> falls back to Codex.
    const fresh = makeStore();
    try {
      const seen: string[] = [];
      const runner: CommandRunner = async (cmd) => {
        seen.push(cmd);
        if (cmd.endsWith("claude")) {
          return okResult("", { code: 1, stderr: "Error: 429 rate limit exceeded" });
        }
        return okResult(codexJsonOk("Fallback answer from Codex. https://example.org/docs"));
      };
      const res = await searchWeb(
        fresh.store,
        { question: "Current TypeScript version", approver: "alex", now: T0 },
        {
          runner,
          locate: bin => `/bin/${bin}`,
          codexHomeSource: () => fakeCodexSource,
          claudeToken: () => "test-access-token",
          home: fakeHome,
          lookup: PUBLIC_LOOKUP,
        },
      );
      expect(seen).toEqual(["/bin/claude", "/bin/codex"]);
      expect(res).toMatchObject({ ok: true, searcher: "codex" });
    } finally {
      fresh.store.close();
      rmSync(fresh.dir, { recursive: true, force: true });
    }
  });

  test("a Claude sign-in that is missing or has run out goes straight to Codex, which never gets Claude's token", async () => {
    const seen: { command: string; env: Record<string, string> }[] = [];
    const res = await searchWeb(store, { question: "Current TypeScript version", approver: "alex", now: T0 }, {
      runner: async (command, _args, opts) => { seen.push({ command, env: { ...(opts?.env as Record<string, string>) } }); return okResult(codexJsonOk("It is out. https://example.org/docs")); },
      locate: bin => `/bin/${bin}`,
      codexHomeSource: () => fakeCodexSource,
      claudeToken: () => null,
      home: fakeHome,
      lookup: PUBLIC_LOOKUP,
    });
    expect(res).toMatchObject({ ok: true, searcher: "codex" });
    expect(seen.map(one => one.command)).toEqual(["/bin/codex"]);
    expect(seen[0]!.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  test("claudeAccessToken gives the current access token only, never one that has run out or the refresh token", async () => {
    const saved = (expiresAt: number) => () => JSON.stringify({ claudeAiOauth: { accessToken: "access-value-123", refreshToken: "refresh-value-123", expiresAt } });
    const pending = claudeAccessToken(T0, { read: saved(T0.getTime() + 3_600_000) });
    expect(pending).toBeInstanceOf(Promise);
    expect(await pending).toBe("access-value-123");
    expect(await claudeAccessToken(T0, { read: saved(T0.getTime() + 30_000) })).toBe("access-value-123");
    expect(await claudeAccessToken(T0, { read: saved(T0.getTime() - 1) })).toBeNull();
    expect(await claudeAccessToken(T0, { read: () => null })).toBeNull();
    expect(await claudeAccessToken(T0, { read: () => "not json" })).toBeNull();
  });

  test("a scripted journey's stand-in sign-in comes only from its own process, and only where the Keychain is never read", async () => {
    const mark = Symbol.for("toolroll.test.claude-sign-in"), own = globalThis as Record<symbol, unknown>, store = process.env["TOOLROLL_SECRET_STORE"];
    const home = mkdtempSync(join(tmpdir(), "so-no-sign-in-"));
    const spawnBefore = childProcess.spawn;
    expect(store).toBe("files");
    expect(await claudeAccessToken(T0, { platform: "darwin" })).toBeNull();
    try {
      await import("../scripts/fixtures/claude-sign-in.mjs");
      expect(await claudeAccessToken(T0, { platform: "darwin" })).toBe("journey-stand-in");
      // A real install keeps its secrets elsewhere: there, the mark says nothing.
      delete process.env["TOOLROLL_SECRET_STORE"];
      expect(await claudeAccessToken(T0, { platform: "linux", home })).toBeNull();
    } finally {
      process.env["TOOLROLL_SECRET_STORE"] = store;
      delete own[mark];
      childProcess.spawn = spawnBefore;
      syncBuiltinESMExports();
      rmSync(home, { recursive: true, force: true });
    }
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(name => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name));
    expect(files.filter(name => readFileSync(join("src", name), "utf8").includes("toolroll.test.claude-sign-in"))).toEqual(["invoke.ts"]);
  });

  test("web search redacts the exact sign-in before returning the answer and sources", async () => {
    const token = "juniper-test-access";
    const result = await searchWeb(store, { question: "Elm news", approver: "alex", now: T0 }, {
      clock: () => T0, locate: name => name === "claude" ? "/fixture/claude" : null,
      startProxy: async () => ({ url: "http://127.0.0.1:9999", close: async () => {} }),
      claudeToken: () => token,
      runner: async () => okResult(claudeStreamOk(`Elm ${token} https://example.org/${token}`)),
    });
    expect(result.ok && result.answer.includes("Elm [redacted]")).toBe(true);
    expect(JSON.stringify(result).includes(token)).toBe(false);
  });

  test("web search can time out while a plan waits for the same Claude renewal", async () => {
    const waiting = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    let fresh = false, requests = 0, searches = 0;
    const login = {
      store, platform: "darwin" as const, clock: () => T0,
      read: () => JSON.stringify({ claudeAiOauth: { accessToken: "fixture-access", expiresAt: T0.getTime() + (fresh ? 600_000 : -1) } }),
      renew: async (signal: AbortSignal) => {
        requests++;
        waiting.resolve(signal);
        await finish.promise;
        fresh = true;
      },
    };
    const plan = claudeAccessToken(T0, login);
    const request = await waiting.promise;
    try {
      const web = await searchWeb(store, { question: "Latest Elm version", approver: "alex", now: T0 }, {
        timeoutMs: 300, clock: login.clock, locate: name => name === "claude" ? "/fixture/claude" : null,
        startProxy: async () => ({ url: "http://127.0.0.1:9999", close: async () => {} }),
        claudeToken: (now, opts) => claudeAccessToken(now, { ...login, ...opts }),
        runner: async () => { searches++; return okResult(""); },
      });
      expect(web).toMatchObject({ ok: false, message: expect.stringContaining("timed out") });
      expect(request.aborted).toBe(false);
      expect({ requests, searches }).toEqual({ requests: 1, searches: 0 });
    } finally { finish.resolve(); }
    expect(await plan).toBe("fixture-access");
  });

  test("keychain token lookup runs asynchronously under the overall search deadline and Stop signal", async () => {
    // 1. Slow async token lookup keeps the event loop ticking and its elapsed time comes out of runner's timeoutMs.
    let runnerTimeoutMs = -1;
    let ticksDuringLookup = 0;
    const res = await searchWeb(
      store,
      { question: "Current Node LTS", approver: "alex", now: T0 },
      {
        timeoutMs: 1_200,
        locate: bin => (bin === "claude" ? "/bin/claude" : null),
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
        claudeToken: async () => {
          const ticker = setInterval(() => { ticksDuringLookup += 1; }, 20);
          ticker.unref?.();
          await new Promise<void>(resolve => { setTimeout(resolve, 250).unref(); }); // guard: bound simulated slow keychain lookup
          clearInterval(ticker);
          return "async-access-token";
        },
        runner: async (_cmd, _args, opts) => {
          runnerTimeoutMs = opts?.timeoutMs ?? -1;
          expect(opts?.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("async-access-token");
          return okResult(claudeStreamOk("Node 22. https://nodejs.org"));
        },
      },
    );
    expect(res.ok, res.ok ? "" : res.message).toBe(true);
    expect(ticksDuringLookup).toBeGreaterThanOrEqual(2);
    expect(runnerTimeoutMs).toBeGreaterThan(0);
    expect(runnerTimeoutMs).toBeLessThan(1_050);

    // 2. Stop signal cancels a stalled token lookup promptly and never spawns the searcher.
    let spawns = 0;
    const stop = new AbortController();
    let tokenEntered = () => {};
    const entered = new Promise<void>(resolve => { tokenEntered = resolve; });
    const stoppedSearch = searchWeb(
      store,
      { question: "Current Node LTS", approver: "alex", now: T0, signal: stop.signal },
      {
        timeoutMs: 10_000,
        locate: bin => (bin === "claude" ? "/bin/claude" : null),
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
        claudeToken: () => {
          tokenEntered();
          return new Promise<string | null>(() => {});
        },
        runner: async () => {
          spawns += 1;
          return okResult(claudeStreamOk("should not run"));
        },
      },
    );
    await entered;
    stop.abort();
    const stopRace = await Promise.race([
      stoppedSearch,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 500).unref(); }), // guard: bound stop cancellation wait
    ]);
    expect(stopRace).not.toBe("hung");
    expect(stopRace).toMatchObject({ ok: false });
    expect(spawns).toBe(0);

    // 3. Overall search deadline cancels a stalled token lookup without spawning the searcher.
    const timedOutSearch = searchWeb(
      store,
      { question: "Current Node LTS", approver: "alex", now: T0 },
      {
        timeoutMs: 500,
        locate: bin => (bin === "claude" ? "/bin/claude" : null),
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
        claudeToken: () => new Promise<string | null>(() => {}),
        runner: async () => {
          spawns += 1;
          return okResult(claudeStreamOk("should not run"));
        },
      },
    );
    const timeoutRace = await Promise.race([
      timedOutSearch,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 1500).unref(); }), // guard: bound search timeout ceiling
    ]);
    expect(timeoutRace).not.toBe("hung");
    expect(timeoutRace).toMatchObject({ ok: false });
    expect(spawns).toBe(0);

    // 4. stillAllowed refusal wording names access/reply, never "turned off".
    const revokedSearch = await searchWeb(
      store,
      { question: "Current Node LTS", approver: "alex", now: T0 },
      { stillAllowed: () => false, locate: bin => `/bin/${bin}`, claudeToken: () => "tok" },
    );
    expect(revokedSearch).toMatchObject({ ok: false, revoked: true });
    if (!revokedSearch.ok) {
      expect(revokedSearch.message.toLowerCase()).not.toContain("turned off");
      expect(revokedSearch.message).toMatch(/access|ended/i);
    }
    const revokedFetch = await fetchPublicHttps("https://example.com/", {
      lookup: PUBLIC_LOOKUP,
      stillAllowed: () => false,
    });
    expect(revokedFetch).toMatchObject({ ok: false, revoked: true });
    if (!revokedFetch.ok) {
      expect(revokedFetch.message.toLowerCase()).not.toContain("turned off");
      expect(revokedFetch.message).toMatch(/access|ended/i);
    }

    // 5. Real spawned keychain helper (fake `security` binary) never freezes the event loop and honors timeout & Stop.
    const slowSecurity = join(dir, "fake-security-ok");
    const payload = JSON.stringify({
      claudeAiOauth: { accessToken: "spawned-access-token-123", expiresAt: T0.getTime() + 3_600_000 },
    });
    writeFileSync(
      slowSecurity,
      `#!/bin/sh\n${JSON.stringify(process.execPath)} -e 'setTimeout(() => { process.stdout.write(${JSON.stringify(payload)} + "\\n"); }, 150)'\n`,
    );
    chmodSync(slowSecurity, 0o755);
    let subTicks = 0;
    const subTicker = setInterval(() => { subTicks += 1; }, 20);
    subTicker.unref?.();
    const spawnedTok = await claudeAccessToken(T0, { platform: "darwin", binary: slowSecurity, timeoutMs: 2_000 });
    clearInterval(subTicker);
    expect(spawnedTok).toBe("spawned-access-token-123");
    expect(subTicks).toBeGreaterThanOrEqual(2);

    const hangSecurity = join(dir, "fake-security-hang");
    const startedFile = join(dir, "security-started");
    writeFileSync(
      hangSecurity,
      `#!/bin/sh\n: > ${JSON.stringify(startedFile)}\nexec ${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 30000)'\n`,
    );
    chmodSync(hangSecurity, 0o755);

    const stopKeychain = new AbortController();
    const pendingStop = claudeAccessToken(T0, {
      platform: "darwin",
      binary: hangSecurity,
      timeoutMs: 10_000,
      signal: stopKeychain.signal,
    });
    // Wait until the fake binary has actually spawned before triggering Stop.
    const waitStarted = async (): Promise<void> => {
      for (let i = 0; i < 100 && !existsSync(startedFile); i++) {
        await new Promise<void>(resolve => { setTimeout(resolve, 10).unref(); }); // guard: bound poll for child startup marker
      }
    };
    await waitStarted();
    stopKeychain.abort();
    const abortedTok = await Promise.race([
      pendingStop,
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 500).unref(); }), // guard: bound child abort wait
    ]);
    expect(abortedTok).toBeNull();

    const timedOutTok = await Promise.race([
      claudeAccessToken(T0, { platform: "darwin", binary: hangSecurity, timeoutMs: 120 }),
      new Promise<"hung">(resolve => { setTimeout(() => resolve("hung"), 1000).unref(); }), // guard: bound child timeout wait
    ]);
    expect(timedOutTok).toBeNull();
  });

  test("a program installed under the home folder gives its own package and nothing around it", () => {
    const modules = join(fakeHome, "node", "lib", "node_modules");
    const codex = join(modules, "@openai", "codex");
    mkdirSync(join(codex, "bin"), { recursive: true });
    writeFileSync(join(codex, "package.json"), "{}");
    writeFileSync(join(codex, "bin", "codex.js"), "");
    expect(programFolder(join(codex, "bin", "codex.js"), fakeHome)).toBe(codex);
    // A lone program, a project that isn't an installed package, and anything outside the home folder: no folder at all.
    mkdirSync(join(fakeHome, "project", "bin"), { recursive: true });
    writeFileSync(join(fakeHome, "project", "package.json"), "{}");
    expect(programFolder(join(fakeHome, "project", "bin", "tool"), fakeHome)).toBeNull();
    expect(programFolder(join(fakeHome, ".local", "bin", "claude"), fakeHome)).toBeNull();
    expect(programFolder("/usr/local/lib/node_modules/codex/bin/codex.js", fakeHome)).toBeNull();
  });

  test("timeout returns partial streamed findings with notice and still records usage", async () => {
    const partialStdout = [
      JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6" }),
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "Partial finding so far from https://example.com/release" }] },
      }),
    ].join("\n");

    const res = await searchWeb(
      store,
      { question: "Long research query", approver: "alex", now: T0 },
      {
        runner: async () => okResult(partialStdout, { code: 1, signal: "SIGTERM", timedOut: true }),
        locate: bin => (bin === "claude" ? "/bin/claude" : null),
        claudeToken: () => "test-access-token",
        home: fakeHome,
        lookup: PUBLIC_LOOKUP,
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.partial).toBe(true);
      expect(res.timedOut).toBe(true);
      expect(res.answer).toContain("Partial finding so far");
      expect(res.sources).toEqual(["https://example.com/release"]);
      expect(res.notice).toMatch(/60-second limit/i);
    }
    const row = store.handle.prepare("SELECT state, failure_reason, kind FROM chat_turn LIMIT 1").get();
    expect(row).toEqual({ state: "failed", failure_reason: "timeout", kind: "web-search" });
  });

  test("buildWebSearcherFence grants no sign-in file or keychain, and guards the database", () => {
    const claudeJson = join(fakeHome, ".claude.json");
    writeFileSync(claudeJson, '{"oauthAccount":{}}', { mode: 0o600 });
    const scratchDir = mkdtempSync(join(tmpdir(), "so-fence-spec-"));
    try {
      const spec = buildWebSearcherFence({
        provider: "claude",
        databaseFile: store.databaseFile(),
        scratchDir,
        proxyPort: 45123,
        repos: [join(dir, "repo-a")],
        home: fakeHome,
      });
      expect(spec.confinement).toBe("required");
      expect(spec.fence).toContain(fakeHome);
      expect(spec.fence).toContain(join(dir, "repo-a"));
      expect(JSON.stringify(spec.fenceGrants)).not.toContain(realpathSync(claudeJson));
      expect(spec.fenceGrants.keychain).toBeUndefined();
      expect(spec.fenceGrants.readable).not.toContain(fakeHome);
      expect(spec.fenceGrants.guard).toEqual({ databaseFile: store.databaseFile(), agent: "claude", home: realpathSync(fakeHome) });
      expect(spec.fenceGrants.runFolders?.own).toBe(realpathSync(scratchDir));
      expect(spec.fenceGrants.network).toEqual({ mode: "open" });
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  test("real startScoutProxy rejects loopback and private targets", async () => {
    const proxy = await startScoutProxy({
      lookup: async host => (host === "internal.test" ? ["127.0.0.1"] : ["10.0.0.5"]),
    });
    try {
      const port = Number(new URL(proxy.url).port);
      const { createConnection } = await import("node:net");
      const status = await new Promise<string>((resolveStatus, rejectStatus) => {
        const sock = createConnection({ host: "127.0.0.1", port }, () => {
          sock.write("CONNECT internal.test:443 HTTP/1.1\r\nHost: internal.test:443\r\n\r\n");
        });
        let buf = "";
        sock.on("data", chunk => {
          buf += chunk.toString("utf8");
          if (buf.includes("\r\n")) {
            sock.destroy();
            resolveStatus(buf.split("\r\n")[0] ?? "");
          }
        });
        sock.once("error", rejectStatus);
      });
      expect(status).toMatch(/HTTP\/1\.1 403/);
    } finally {
      await proxy.close();
    }
  });
});
