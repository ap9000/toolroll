/**
 * BREACH (compress.ts, csrf-mask.ts): a compressed page never carries the session's form token itself. Each occurrence
 * is a fresh mask of it, which verifies; two answers carry different bytes; a mask altered anywhere, or a mask of
 * another session's token, is refused. An uncompressed answer is unchanged.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, expect, test } from "vitest";
import { T0 } from "../../test/serve-kit.js";
import { addApprover } from "../scope.js";
import { createDecisionServer } from "../serve.js";
import { openStore, type Store } from "../store.js";
import { csrfMatches, maskCsrf, maskCsrfIn } from "./csrf-mask.js";
import { unmaskTokens } from "../browser/workspace-client.js";

const RAW = "0123456789abcdef".repeat(4);
const OTHER = "fedcba9876543210".repeat(4);
/** One hex digit of `token` at `at`, changed. */
const flip = (token: string, at: number) => token.slice(0, at) + (token[at] === "0" ? "1" : "0") + token.slice(at + 1);

test.each([
  ["the token itself", RAW, true],
  ["a mask of it", maskCsrf(RAW), true],
  ["another session's token", OTHER, false],
  ["a mask of another session's token", maskCsrf(OTHER), false],
  ["a mask with one mask digit changed", flip(maskCsrf(RAW), 1), false],
  ["a mask with one masked digit changed", flip(maskCsrf(RAW), 100), false],
  ["a mask cut short", maskCsrf(RAW).slice(0, -2), false],
  ["a mask in capitals", maskCsrf(RAW).toUpperCase(), false],
  ["nothing", "", false],
  ["no field at all", null, false],
])("a posted token: %s", (_, given, verifies) => {
  expect(csrfMatches(given, RAW)).toBe(verifies);
});

test("every occurrence is its own mask, none is the token, and the page restores the token from each", () => {
  const body = JSON.stringify({ version: 1, csrf: RAW, pageHtml: `<input name="csrf" value="${RAW}"><input name="csrf" value="${RAW}">`, other: OTHER });
  const masked = maskCsrfIn(body, RAW);
  expect(masked).not.toContain(RAW);
  const masks = masked.match(/m[0-9a-f]{128}/g)!;
  expect(masks).toHaveLength(3);
  expect(new Set(masks).size).toBe(3);
  for (const mask of masks) expect(csrfMatches(mask, RAW)).toBe(true);
  expect(maskCsrfIn(body, RAW)).not.toBe(masked);
  // The page (browser/workspace-client.ts) puts the token back exactly, and leaves everything else alone.
  expect(unmaskTokens(masked)).toBe(body);
  expect(unmaskTokens(maskCsrfIn(body.replace(`"csrf":"${RAW}"`, `"csrf":"${OTHER}"`), OTHER))).toBe(body.replace(`"csrf":"${RAW}"`, `"csrf":"${OTHER}"`));
});

let store: Store, server: Server, port: number, dir: string, cookie: string, raw: string;

function get(path: string, encoding: string | null): Promise<{ status: number; encoding: string | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path, headers: { cookie, accept: "text/html", ...(encoding === null ? {} : { "accept-encoding": encoding }) } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk as Buffer));
      response.on("end", () => {
        const body = Buffer.concat(chunks), coding = response.headers["content-encoding"];
        const text = (coding === "br" ? brotliDecompressSync(body) : coding === "gzip" ? gunzipSync(body) : body).toString("utf8");
        resolve({ status: response.statusCode!, encoding: coding, text });
      });
    });
    request.on("error", reject);
    request.end();
  });
}
/** A harmless signed-in act (forget the remembered password): 303 when its token verifies, 403 when not. */
const post = (token: string) => fetch(`http://127.0.0.1:${port}/session/forget-password`, { method: "POST", redirect: "manual",
  headers: { cookie, origin: `http://127.0.0.1:${port}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: token, return: "/settings" }) });
const tokensIn = (text: string) => [...text.matchAll(/name="csrf" value="([^"]+)"/g)].map(match => match[1]!);

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "so-csrf-mask-"));
  mkdirSync(join(dir, "config"));
  store = openStore(join(dir, "toolroll.db"));
  for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  server = createDecisionServer({ store, evidenceRoot: join(dir, "evidence"), repo: "/repo/main", configDir: join(dir, "config"), telegramTokenFile: join(dir, "config", "telegram-token") });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as { port: number }).port;
  const login = await fetch(`http://127.0.0.1:${port}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: alex.token }), redirect: "manual" });
  cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const plain = await get("/settings", null);
  [raw] = tokensIn(plain.text) as [string];
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a compressed page reflecting a guess carries only fresh masks of the token; each verifies, and an altered one is refused", async () => {
  expect(raw).toMatch(/^[0-9a-f]{64}$/);
  // A search page reflects what the request asked for, right next to the page's forms: the BREACH shape.
  const guess = `/search?q=${raw.slice(0, 16)}`;
  for (const coding of ["br", "gzip"]) {
    const [one, two] = [await get(guess, coding), await get(guess, coding)];
    expect([one.status, one.encoding, two.encoding]).toEqual([200, coding, coding]);
    for (const page of [one, two]) {
      expect(page.text).not.toContain(raw);
      expect(page.text).toMatch(/"csrf":"m[0-9a-f]{128}"/);
    }
    const [first, second] = [tokensIn((await get("/settings/integrations", coding)).text), tokensIn((await get("/settings/integrations", coding)).text)];
    expect(first.length).toBeGreaterThan(1);
    expect(new Set([...first, ...second]).size).toBe(first.length + second.length);
    expect((await post(first[0]!)).status).toBe(303);
    expect((await post(second.at(-1)!)).status).toBe(303);
    expect((await post(flip(first[0]!, 7))).status).toBe(403);
    expect((await post(flip(first[0]!, 120))).status).toBe(403);
  }
  // Uncompressed, the page is as it always was: the token itself, which still verifies.
  const plain = await get("/settings", "identity");
  expect(plain.encoding).toBeUndefined();
  expect(new Set(tokensIn(plain.text))).toEqual(new Set([raw]));
  expect((await post(raw)).status).toBe(303);
});

test("a sensitive page (a password field, a one-time value: chrome.ts authoredSensitive) is never compressed, in either coding", async () => {
  for (const coding of ["br", "gzip"]) {
    const page = await get("/settings/sessions?echo=guess", coding);
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/type="password"/);
    expect(page.encoding, coding).toBeUndefined();
  }
});
