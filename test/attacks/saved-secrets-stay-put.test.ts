/** A saved secret goes only where it was given, and is never left in words that are kept. */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { redactSecretAssignments } from "../../src/builder.js";
import { readEmailSettings, saveEmailSettings } from "../../src/email-settings.js";
import { runRequest, setFlowSecret } from "../../src/flow-actions.js";
import { exchangeOidcCode, newOidcVisit } from "../../src/oidc.js";
import { testTool, validateToolSpec } from "../../src/project-tools.js";
import { saveSsoSettings } from "../../src/sso-settings.js";

let dir: string;
const servers: Server[] = [];
beforeEach(() => { dir = realpathSync(mkdtempSync(join(tmpdir(), "saved-secrets-"))); });
afterEach(async () => {
  await Promise.all(servers.splice(0).map(one => new Promise(done => one.close(done))));
  rmSync(dir, { recursive: true, force: true });
});
const listen = async (handler: Parameters<typeof createServer>[1]) => {
  const server = createServer(handler!);
  servers.push(server);
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

test("a tool's sign-in headers never follow a redirect", async () => {
  const seen: (string | undefined)[] = [];
  const elsewhere = await listen((request, response) => { seen.push(String(request.headers["x-key"])); response.end("{}"); });
  const tool = await listen((_request, response) => { response.writeHead(307, { location: elsewhere }).end(); });
  const spec = validateToolSpec({ name: "orders", transport: "http", url: tool, secrets: [{ name: "ORDERS_KEY", optional: false }], headerSecrets: { "x-key": "ORDERS_KEY" } });
  const tested = await testTool(spec, { ORDERS_KEY: "value-for-orders-only" }, { server: { problem: "not a local command" } as never });
  expect(tested.ok).toBe(false);
  expect(seen).toEqual([]);
});

test("a workflow's secret isn't sent on when the address redirects", async () => {
  const seen: (string | undefined)[] = [];
  const elsewhere = await listen((request, response) => { seen.push(String(request.headers["x-key"])); response.end("moved"); });
  const step = await listen((_request, response) => { response.writeHead(307, { location: elsewhere }).end(); });
  const repo = join(dir, "repo");
  setFlowSecret(dir, repo, "SHOP_KEY", "value-for-shop-only");
  const card = { title: "", description: "", note: "", outputs: {} } as never;
  const send = (headers: Record<string, string>) => runRequest({ request: { method: "GET", url: step, headers, body: null } } as never, card, repo, { fetch, dir });
  expect(await send({ "x-key": "{{secret.SHOP_KEY}}" })).toMatchObject({ state: "failed", said: expect.stringContaining("won't pass your secret on") });
  expect(seen).toEqual([]);
  expect(await send({})).toMatchObject({ state: "passed", output: "moved" });
});

test("a sign-in provider's token address can't send the client secret elsewhere", async () => {
  const seen: string[] = [];
  const elsewhere = await listen((request, response) => { request.on("data", chunk => seen.push(String(chunk))); request.on("end", () => response.end(JSON.stringify({ id_token: "x" }))); });
  const token = await listen((_request, response) => { response.writeHead(307, { location: elsewhere }).end(); });
  const answer = await exchangeOidcCode({ token } as never, { clientId: "toolroll", clientSecret: "client-value-1" } as never, "code", newOidcVisit(), "http://127.0.0.1/back");
  expect(answer.ok).toBe(false);
  expect(seen).toEqual([]);
});

test("a saved mail password isn't sent to a server it wasn't given for", () => {
  const form = { host: "smtp.shop.example", port: 587, secure: "", user: "a@shop.example", from: "a@shop.example", password: "app-password-1", imapHost: "imap.shop.example" };
  expect(saveEmailSettings(dir, form).ok).toBe(true);
  for (const change of [{ host: "smtp.other.example" }, { imapHost: "imap.other.example" }]) {
    expect(saveEmailSettings(dir, { ...form, password: "", ...change })).toEqual({ ok: false, message: "Enter the mail password again: the server changed." });
  }
  expect(readEmailSettings(dir)).toMatchObject({ host: "smtp.shop.example", imap: { host: "imap.shop.example" } });
  expect(saveEmailSettings(dir, { ...form, from: "b@shop.example", password: "" }).ok).toBe(true);
  expect(readEmailSettings(dir)?.password).toBe("app-password-1");
  expect(saveEmailSettings(dir, { ...form, host: "relay.shop.example", imapHost: "", user: "", password: "" }).ok).toBe(true);
  expect(readEmailSettings(dir)?.password).toBe("");
});

test("a saved client secret isn't sent to a new sign-in provider", () => {
  const form = { issuer: "https://one.example", clientId: "toolroll", clientSecret: "client-value-1", label: "Work", scopes: "openid", groupsClaim: "groups", passwords: "everyone", rules: [{ group: "staff", role: "viewer", projects: ["all"] }] };
  const first = saveSsoSettings(dir, form, null);
  if (!first.ok) throw new Error(first.said);
  expect(saveSsoSettings(dir, { ...form, issuer: "https://two.example", clientSecret: "" }, first.settings)).toEqual({ ok: false, said: "Enter the client secret again: the issuer changed. If the new one uses no secret, turn this sign-in off first." });
  expect(saveSsoSettings(dir, { ...form, label: "Office", clientSecret: "" }, first.settings)).toMatchObject({ ok: true, settings: { clientSecret: "client-value-1" } });
});

test("a kept error blanks the whole sign-in header, not just its first word", () => {
  for (const scheme of ["Bearer", "Basic", "token"]) expect(redactSecretAssignments(`curl -H Authorization: ${scheme} abc123 failed`)).toBe("curl -H Authorization: [redacted] failed");
  for (const [said, kept] of [
    ["token_type: bearer\naccess_token: abc123", "token_type: [redacted]\naccess_token: [redacted]"],
    ["token_type: bearer access_token: abc123", "token_type: [redacted]"],
    ["Authorization: Bearer secret_abc123: 401", "Authorization: [redacted]"],
    ["token_type: bearer Authorization: Basic abc123 next", "token_type: [redacted] next"],
    [`ACCESS_TOKEN="Bearer abc123" next`, "ACCESS_TOKEN=[redacted] next"],
    [`AUTHORIZATION='Basic abc123' next`, "AUTHORIZATION=[redacted] next"],
    [`{"Authorization": "Bearer abc123"} next`, `{"Authorization": [redacted]} next`],
    [String.raw`{\"password\":\"abc123\"} next`, String.raw`{\"password\":[redacted]} next`],
    [`PASSWORD="three secret words" next`, "PASSWORD=[redacted] next"],
    [String.raw`{\"password\":\"three secret words\"} next`, String.raw`{\"password\":[redacted]} next`],
    [String.raw`PASSWORD="a \"quoted\" secret" next`, "PASSWORD=[redacted] next"],
    [String.raw`\"token\": \"Bearer a \\\"b\\\" c\" next`, String.raw`\"token\": [redacted] next`],
    [`Authorization: Bearer "abc 123" next`, "Authorization: [redacted] next"],
    [`{"password":"abc123","token":"four secret words"} next`, `{"password":[redacted],"token":[redacted]} next`],
    [String.raw`{\"password\":\"abc123\",\"token\":\"four secret words\"} next`, String.raw`{\"password\":[redacted],\"token\":[redacted]} next`],
    [`password=abc123,token="four secret words" next`, "password=[redacted]"],
    [`PASSWORD='abc'"four secret words" next`, "PASSWORD=[redacted]"],
    [`curl -H "Authorization: Bearer abc123" -H "X-Api-Token: def456" https://a.example`, `curl -H "Authorization: [redacted]" -H "X-Api-Token: [redacted]" https://a.example`],
    [`curl -H 'Authorization: Bearer abc123' -H 'X-Api-Token: def456' next`, `curl -H 'Authorization: [redacted]' -H 'X-Api-Token: [redacted]' next`],
    [`"password=abc123","token=four secret words" next`, `"password=[redacted]","token=[redacted]" next`],
    [`say ""token="abc123" next`, `say ""token=[redacted] next`],
    [`PASSWORD=abc" four secret words" next`, "PASSWORD=[redacted]"],
    [`PASSWORD='abc',restOfSecret next`, "PASSWORD=[redacted]"],
    [`connect(password='abc 123', user='alex')`, "connect(password=[redacted], user='alex')"],
    [`["Authorization: Bearer abc123", "X-Api-Token: def456"]`, `["Authorization: [redacted]", "X-Api-Token: [redacted]"]`],
    [`Error("token=abc123") failed with "password: def456"`, `Error("token=[redacted]") failed with "password: [redacted]"`],
    [String.raw`PASSWORD="abc123\\" "X-Api-Token: def456"`, `PASSWORD=[redacted] "X-Api-Token: [redacted]"`],
    [String.raw`PASSWORD="abc123\\" TOKEN=" def456" next`, "PASSWORD=[redacted] TOKEN=[redacted] next"],
    [String.raw`PASSWORD="abc123"\ def456 next`, "PASSWORD=[redacted]"],
    [`token_type: bearer "access_token" : "abc123"`, "token_type: [redacted]"],
    [`token_type: bearer "access_token":\n  "abc123"\nnext line`, "token_type: [redacted]\nnext line"],
    [`token_type: bearer "access_token": "abc123"`, "token_type: [redacted]"],
    [`token_type: bearer "Authorization": "Bearer abc123"`, "token_type: [redacted]"],
    ["password:\nhunter2 extra", "password:\n[redacted] extra"],
    ["token:\nabc123 next", "token:\n[redacted] next"],
    ["password=\nabc123 next", "password=\n[redacted] next"],
    ["TOKEN\n= abc123 next", "TOKEN\n= [redacted] next"],
    [`"password"\n:\n\nabc123 next`, `"password"\n:\n\n[redacted] next`],
    [`{"token": "abc123")def456 next`, `{"token": [redacted]`],
    [`"access_token"=\n  "api_key\n= abc123 next`, `"access_token"=\n  [redacted]\n= [redacted]`],
    // An empty value can't be told from one on the next line, so words after it go too.
    ["GITHUB_TOKEN=\nfatal: permission denied", "GITHUB_TOKEN=\n[redacted] denied"],
    ["Authorization:\n  Bearer abc123\nnext", "Authorization:\n  [redacted]\nnext"],
    ["Password:\nabc123\nnext line", "Password:\n[redacted]\nnext line"],
    [`"access_token":\n"abc 123"\nnext line`, `"access_token":\n[redacted]\nnext line`],
    ["token:\r\n\r\n  abc123", "token:\r\n\r\n  [redacted]"],
    ["token:\u00a0Bearer\u00a0abc123 next", "token:\u00a0[redacted] next"],
    ["Authorization:\nBearer abc123\nnext line", "Authorization:\n[redacted]\nnext line"],
    ["secrets:\n  password: abc123\nnext line", "secrets:\n  [redacted]\nnext line"],
    ["secrets:\n\n  db: abc123 next", "secrets:\n\n  [redacted] next"],
    [`secrets: "password": "abc 123" next`, "secrets: [redacted] next"],
    [`token: "note: abc 123" next`, "token: [redacted] next"],
    ["token: password: abc123 next", "token: [redacted] next"],
    [`Authorization: Digest username="alex", response="abc123"\nnext`, "Authorization: [redacted]\nnext"],
    [`"secrets: 'db': three secret words" next`, `"secrets: [redacted]" next`],
    ["secrets: { db: abc123 }\nnext", "secrets: [redacted]\nnext"],
    [`{"tokens": ["abc 123", "def 456"]}`, `{"tokens": [redacted]`],
    ["token=[redacted] next", "token=[redacted] next"],
    [`SECRET='never closed abc123\nnext line`, "SECRET=[redacted]\nnext line"],
    ["Authorization: Bearer secret_abc123= failed", "Authorization: [redacted]"],
    ["X-Auth-Token: Bearer abc123", "X-Auth-Token: [redacted]"],
    ["ACCESS_TOKEN=Bearer abc123 next", "ACCESS_TOKEN=[redacted] next"],
    // Ending in "=", it could be a name whose value is the next word, so that word goes too.
    ["Authorization: Basic dXNlcjpwYXM= next line", "Authorization: [redacted] line"],
  ]) expect(redactSecretAssignments(said!)).toBe(kept);
});

test("blanking a saved error stays quick however odd the text is", () => {
  const slash = "\\";
  for (const text of ["token".repeat(200_000), `token=${slash.repeat(1_000_000)}`, `token="${"x y".repeat(300_000)}"`, `token=${'a"b c"'.repeat(200_000)}`, 'token="'.repeat(150_000), "token=bearer ".repeat(80_000), `token=${"bearer ".repeat(150_000)}`, `token${" ".repeat(1_000_000)}`, "?token".repeat(150_000), `//${"a:".repeat(400_000)}`, `token:${"\n".repeat(1_000_000)}`, "token:\n \n".repeat(150_000), `token=${"a:".repeat(300_000)}`, "a ".repeat(500_000)]) {
    const started = performance.now();
    redactSecretAssignments(text);
    expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(1_000);
  }
});
