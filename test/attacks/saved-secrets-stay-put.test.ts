/** A saved secret goes only where it was given, and is never left in words that are kept. */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { redactSecretAssignments } from "../../src/builder.js";
import { readEmailSettings, saveEmailSettings } from "../../src/email-settings.js";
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

test("a saved mail password isn't sent to a server it wasn't given for", () => {
  const form = { host: "smtp.shop.example", port: 587, secure: "", user: "a@shop.example", from: "a@shop.example", password: "app-password-1", imapHost: "imap.shop.example" };
  expect(saveEmailSettings(dir, form).ok).toBe(true);
  for (const change of [{ host: "smtp.other.example" }, { imapHost: "imap.other.example" }]) {
    expect(saveEmailSettings(dir, { ...form, password: "", ...change })).toEqual({ ok: false, message: "Enter the mail password again: the server changed." });
  }
  expect(readEmailSettings(dir)).toMatchObject({ host: "smtp.shop.example", imap: { host: "imap.shop.example" } });
  expect(saveEmailSettings(dir, { ...form, from: "b@shop.example", password: "" }).ok).toBe(true);
  expect(readEmailSettings(dir)?.password).toBe("app-password-1");
});

test("a saved client secret isn't sent to a new sign-in provider", () => {
  const form = { issuer: "https://one.example", clientId: "toolroll", clientSecret: "client-value-1", label: "Work", scopes: "openid", groupsClaim: "groups", passwords: "everyone", rules: [{ group: "staff", role: "viewer", projects: ["all"] }] };
  const first = saveSsoSettings(dir, form, null);
  if (!first.ok) throw new Error(first.said);
  expect(saveSsoSettings(dir, { ...form, issuer: "https://two.example", clientSecret: "" }, first.settings)).toEqual({ ok: false, said: "Enter the client secret again: the issuer changed." });
  expect(saveSsoSettings(dir, { ...form, label: "Office", clientSecret: "" }, first.settings)).toMatchObject({ ok: true, settings: { clientSecret: "client-value-1" } });
});

test("a kept error blanks the whole sign-in header, not just its first word", () => {
  for (const scheme of ["Bearer", "Basic", "token"]) expect(redactSecretAssignments(`curl -H Authorization: ${scheme} abc123 failed`)).toBe("curl -H Authorization: [redacted] failed");
  for (const [said, kept] of [
    ["token_type: bearer\naccess_token: abc123", "token_type: [redacted]\naccess_token: [redacted]"],
    ["token_type: bearer access_token: abc123", "token_type: [redacted]"],
    ["Authorization: Bearer secret_abc123: 401", "Authorization: [redacted]"],
    ["token_type: bearer Authorization: Basic abc123 next", "token_type: [redacted] next"],
    ["Authorization: Bearer secret_abc123= failed", "Authorization: [redacted]"],
    ["X-Auth-Token: Bearer abc123", "X-Auth-Token: [redacted]"],
    ["ACCESS_TOKEN=Bearer abc123 next", "ACCESS_TOKEN=[redacted] next"],
    ["Authorization: Basic dXNlcjpwYXM= next", "Authorization: [redacted] next"],
  ]) expect(redactSecretAssignments(said!)).toBe(kept);
});
