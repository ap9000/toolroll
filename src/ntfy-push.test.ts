import { once } from "node:events";
import { linkSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ntfyPass } from "./ntfy-push.js";
import { pushPass } from "./push.js";
import { openStore } from "./store.js";

const clock = () => new Date("2026-12-26T10:00:00Z");
const alert = { kind: "decision", pushClass: "decision", subject: "Secret prompt: key", body: "/Users/alex/private" } as const;
const owner = "worker";
const secret = "tk_privateCredential";

test("only explicit single-topic endpoints can receive an alert, including after DNS resolution", async () => {
  const store = openStore(":memory:");
  try {
    store.enqueueNotification({ ...alert, dedupeKey: "decision:1" }, clock());
    const options = { clock, owner, configDir: "/nonexistent" };
    for (const url of ["", "off", "http://ntfy.sh/topic", "http://localhost.example.org/topic", "https://user:pw@ntfy.sh/topic",
      "https://ntfy.sh/a?auth=x", "https://ntfy.sh/a#", "https://ntfy.sh/", "https://ntfy.sh/a,b", "https://ntfy.sh/a/b",
      "https://ntfy.sh/../topic", "https://ntfy.sh/%2Ftopic", "https://10.2.3.4/topic", "https://169.254.169.254/meta",
      "https://[::ffff:7f00:1]/topic", "https://[fc00::1]/topic", "https://2130706433/topic", "ftp://example.org/topic"]) {
      expect(await ntfyPass(store, { ...options, env: { TOOLROLL_NTFY_URL: url } }), url).toBeUndefined();
    }
    expect(await ntfyPass(store, { ...options, env: {} })).toBeUndefined();
    const env = { TOOLROLL_NTFY_URL: "https://ntfy.sh/private-topic", TOOLROLL_NTFY_TOKEN: secret };
    expect(await ntfyPass(store, { ...options, env: { ...env, TOOLROLL_NTFY_TOKEN: "bad\r\nX-Email: x" } })).toBeUndefined();
    const hosts: string[] = [];
    for (const answers of [[], ["::1"], ["127.0.0.1"], ["1.1.1.1", "192.168.1.1"], ["64:ff9b::a00:1"]]) {
      const report = await ntfyPass(store, { ...options, env, resolve: async host => { hosts.push(host); return answers; } });
      expect(report).toEqual({ sent: 0, failed: 1 });
    }
    expect(hosts).toEqual(Array(5).fill("ntfy.sh"));
    const saved = JSON.stringify(store.handle.prepare("SELECT * FROM notification_delivery").all());
    expect(saved).toContain("ntfy delivery failed");
    expect(saved).not.toMatch(/private-topic|ntfy.sh|privateCredential|Secret prompt/);
  } finally { store.close(); }
});

test("local delivery keeps credentials at the chosen topic, redacts prompts and retries without duplicating receipts", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "ntfy-")), store = openStore(":memory:");
  const calls: { headers: IncomingHttpHeaders; url?: string | undefined; body: string }[] = [];
  let status = 307;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => {
      calls.push({ headers: req.headers, url: req.url, body });
      res.writeHead(status, { Location: "/other" }).end("private server detail");
    });
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No local listener");
    const url = "http://localhost:" + address.port + "/example-topic";
    const options = { clock, owner, configDir };
    const env = { TOOLROLL_NTFY_URL: url, TOOLROLL_NTFY_TOKEN: secret };
    store.enqueueNotification({ ...alert, dedupeKey: "decision:1" }, clock());
    store.enqueueNotification({ ...alert, recipient: "alex", dedupeKey: "personal" }, clock());
    store.enqueueNotification({ ...alert, dedupeKey: "resolved" }, clock());
    store.resolveEpisode("resolved", clock());
    store.enqueueNotification({ kind: "other", dedupeKey: "routine", subject: "private", body: "private" }, clock());
    expect(await ntfyPass(store, { ...options, env })).toEqual({ sent: 0, failed: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ headers: { authorization: "Bearer " + secret, "x-title": "Toolroll", "x-cache": "no" },
      url: "/example-topic", body: "Open Toolroll to see the update." });
    expect(JSON.stringify(store.handle.prepare("SELECT * FROM notification_delivery").all())).not.toMatch(/private|example-topic/);
    status = 200;
    expect(await ntfyPass(store, { ...options, env })).toEqual({ sent: 1, failed: 0 });
    expect(await ntfyPass(store, { ...options, env })).toEqual({ sent: 0, failed: 0 });
    store.enqueueNotification({ ...alert, dedupeKey: "decision:2" }, clock());
    const path = join(configDir, "ntfy.json");
    const config = JSON.stringify({ url, showTitles: true });
    writeFileSync(join(configDir, "other.json"), config);
    symlinkSync("other.json", path);
    expect(await ntfyPass(store, { ...options, env: {} })).toBeUndefined();
    unlinkSync(path);
    linkSync(join(configDir, "other.json"), path);
    expect(await ntfyPass(store, { ...options, env: {} })).toBeUndefined();
    unlinkSync(path);
    writeFileSync(path, JSON.stringify({ url, showTitles: "yes" }), { mode: 0o600 });
    expect(await ntfyPass(store, { ...options, env: {} })).toBeUndefined();
    writeFileSync(path, config, { mode: 0o600 });
    expect(await ntfyPass(store, { ...options, env: { TOOLROLL_NTFY_TOKEN: secret } })).toBeUndefined();
    expect((await pushPass(store, options)).ntfy).toEqual({ sent: 1, failed: 0 });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers.authorization).toBeUndefined();
    expect(calls[2]!.headers["x-title"]).toBe("Toolroll: Decision needed");
    expect(JSON.stringify(calls)).not.toMatch(/Secret prompt|Users|alex|decision:2|other/);
    // Receipts are scoped to each URL. Resolve earlier episodes before switching destinations.
    store.resolveEpisode("decision:1", clock());
    store.resolveEpisode("decision:2", clock());
    store.enqueueNotification({ ...alert, dedupeKey: "decision:ip" }, clock());
    expect(await ntfyPass(store, { ...options, env: { TOOLROLL_NTFY_URL: "http://127.0.0.1:" + address.port + "/example-topic" } })).toEqual({ sent: 1, failed: 0 });
    expect(calls).toHaveLength(4);
  } finally {
    server.close();
    store.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});
