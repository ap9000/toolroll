import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./cli.js";
import { runRemoteHostCommand } from "./remote-host-cli.js";
import { probeRemoteHostStatus } from "./remote-hosts.js";

let state: string;
beforeEach(() => { state = realpathSync(mkdtempSync(join(tmpdir(), "host-cli-"))); });
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(state, { recursive: true, force: true });
});

const pair = ["pair", "alice@build.example", "--label", "Build server", "--host-key", "SHA256:" + "A".repeat(43)];
async function invoke(...args: string[]) {
  const lines: string[] = [];
  const code = await main(["host", ...args], line => lines.push(line), { operate: { databaseFile: join(state, "orders.db") } });
  expect(lines).toHaveLength(1);
  return { code, text: lines[0]! };
}
async function json(...args: string[]) {
  const { code, text } = await invoke(...args, "--json");
  const data = JSON.parse(text);
  expect(data).toMatchObject({ envelopeVersion: 1, ok: code === 0 });
  return { code, data };
}

test("the local CLI pairs, lists, checks and revokes the same host, including output-file support", async () => {
  expect((await invoke("--help")).text).toContain("toolroll host pair");
  expect(await json("status")).toMatchObject({ code: 0, data: { command: "host status", hosts: [] } });
  const path = join(state, "answer.json");
  const saved = await json(...pair, "--project", "app", "--project", "docs", "-o", path);
  expect(saved).toMatchObject({ code: 0, data: { command: "host pair", host: {
    status: "paired", lastSeenAt: null, allowedProjects: ["app", "docs"], port: 22, label: "Build server",
  } } });
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(saved.data);
  const host = saved.data.host;
  expect(await json("list")).toMatchObject({ code: 0, data: { command: "host list", hosts: [host] } });
  expect((await invoke("list")).text).toContain(host.hostId);
  expect(await json(...pair)).toMatchObject({ code: 3, data: { reason: "duplicate" } });
  expect(await json("revoke", host.hostId)).toMatchObject({ code: 0, data: { command: "host revoke", host: { status: "revoked" } } });
  expect(await json("status", host.hostId)).toMatchObject({ code: 3, data: { reason: "revoked", hosts: [{ availability: "revoked" }] } });
  expect(await json("status")).toMatchObject({ code: 0, data: { hosts: [{ status: "revoked" }] } });
  const customPort = await json("pair", "bob@build.example", "--label", "Alt port", "--host-key", "SHA256:" + "A".repeat(43), "--port", "2222");
  expect(customPort).toMatchObject({ code: 0, data: { host: { port: 2222 } } });
});

test("disconnected status stays distinct from pairing and never prints transport diagnostics", async () => {
  const { data } = await json(...pair);
  const lines: string[] = [];
  const code = await runRemoteHostCommand(["status", data.host.hostId, "--json"], line => lines.push(line), state,
    (dir, id) => probeRemoteHostStatus(dir, id, { lookup: async () => { throw Error("private diagnostic"); } }));
  expect(code).toBe(3);
  expect(JSON.parse(lines[0]!)).toMatchObject({ ok: false, command: "host status", reason: "unavailable",
    hosts: [{ status: "paired", availability: "unavailable", allowedProjects: [], lastSeenAt: null }] });
  expect(lines.join("")).not.toContain("private diagnostic");
});

test("invalid input, machine callers and unreadable state return safe, distinct errors", async () => {
  for (const args of [["pair", "-oProxyCommand=secret", ...pair.slice(2)], [...pair, "--label", "secret"],
    [...pair, "--token", "secret"], [...pair, "--port", "0"], [...pair, "--port", "70000"], [...pair, "--project"], ["revoke"], ["list", "extra"], ["status", "--unknown"]]) {
    const answer = await json(...args);
    expect(answer).toMatchObject({ code: 2, data: { reason: "usage" } });
    expect(JSON.stringify(answer)).not.toContain("secret");
  }
  expect(await json("revoke", "missing")).toMatchObject({ code: 3, data: { reason: "unknown-host" } });
  vi.stubEnv("TOOLROLL_LEAD_TOKEN", "secret");
  expect(await json(...pair)).toMatchObject({ code: 3, data: { reason: "person-only" } });
  vi.unstubAllEnvs();
  expect((await json("list")).data.hosts).toEqual([]);
  writeFileSync(join(state, "remote-hosts", "hosts.json"), "secret", { mode: 0o600 });
  const damaged = await json("list");
  expect(damaged).toMatchObject({ code: 1, data: { reason: "host-registry" } });
  expect(JSON.stringify(damaged)).not.toContain("secret");
});
