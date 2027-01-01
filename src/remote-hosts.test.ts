import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { resolveChildEnv, type ExecResult, type run } from "./exec.js";
import {
  buildHardenedSshTunnelArgs, getRemoteHost, listRemoteHosts, pairRemoteHost, probeRemoteHostStatus, revokeRemoteHost,
} from "./remote-hosts.js";
import type { RunHostEvent } from "./run-host.js";

let state: string, dir: string, file: string;
beforeEach(() => {
  state = realpathSync(mkdtempSync(join(tmpdir(), "host registry ")));
  dir = join(state, "remote-hosts");
  file = join(dir, "hosts.json");
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

const blob = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 7)]);
const key = "ssh-ed25519 " + blob.toString("base64");
const input = {
  label: "Build computer", sshTarget: "alice@build.example", allowedProjects: ["frontend"],
  hostKeyFingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").slice(0, -1),
};
const lookup = async () => ["192.0.2.20"];
const result = (stdout: string, code = 0): ExecResult => ({ code, stdout, stderr: "private diagnostic", timedOut: false, notFound: false });
const keys = result("other ssh-ed25519 YWJj\r\n* " + key + "\r\n");
const event: RunHostEvent = {
  v: 1, seq: 1, at: "2026-01-01T00:00:00.000Z", kind: "stream-event",
  event: { type: "host-status", capabilities: ["status", "run-host-v1"] },
};
const reply = JSON.stringify(event) + "\n";

test("pairing rejects option, shell and socket injection before creating state", () => {
  for (const sshTarget of ["-oProxyCommand=bad", "-u@build", "a@-bad", "*.example", "a@b@c", "user:password@box",
    "box\n-oForwardAgent=yes", "a b", "a;b", "u$(cmd)@host", "box|bad", "127.0.0.1", "a..b"]) {
    expect(() => pairRemoteHost(state, { ...input, sshTarget })).toThrow(/SSH target/);
  }
  for (const patch of [{ port: 0 }, { port: 65536 }, { allowedProjects: ["*"] }, { hostKeyFingerprint: "SHA256:bad" },
    { label: "a\u001b[2J" }, { remoteSocketPath: "-oProxyCommand=x" }, { remoteSocketPath: "/a/../b;cmd" },
    { remoteSocketPath: "example.org:443" }, { privateKey: "never store" }]) {
    expect(() => pairRemoteHost(state, Object.assign({}, input, patch) as typeof input)).toThrow();
  }
  expect(statSync(dir, { throwIfNoEntry: false })).toBeUndefined();
});

test("an atomic private replacement preserves old readers and refuses implicit key or scope changes", () => {
  const host = pairRemoteHost(state, input);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => pairRemoteHost(state, { ...input, sshTarget: "alice@BUILD.example", allowedProjects: ["other"] })).toThrow(/already paired/);
  const fd = openSync(file, "r");
  try {
    revokeRemoteHost(state, host.hostId);
    expect(JSON.parse(readFileSync(fd, "utf8"))).toEqual([host]);
  } finally { closeSync(fd); }
  expect(getRemoteHost(state, host.hostId).status).toBe("revoked");
  expect(pairRemoteHost(state, input).hostId).not.toBe(host.hostId);
});

test("unsafe folders, links, permissive files and damaged records fail closed without overwriting data", () => {
  const other = join(state, "other");
  mkdirSync(other, { mode: 0o700 });
  symlinkSync(other, dir);
  expect(() => listRemoteHosts(state)).toThrow();
  rmSync(dir);
  listRemoteHosts(state);
  const target = join(other, "outside");
  writeFileSync(target, "[]", { mode: 0o600 });
  for (const make of [symlinkSync, linkSync]) {
    make(target, file);
    expect(() => pairRemoteHost(state, input)).toThrow();
    rmSync(file);
  }
  expect(readFileSync(target, "utf8")).toBe("[]");
  const host = pairRemoteHost(state, input);
  chmodSync(file, 0o644);
  expect(() => listRemoteHosts(state)).toThrow();
  chmodSync(file, 0o600);
  for (const bad of ["[", JSON.stringify([{ ...host, port: undefined }]),
    JSON.stringify([{ ...host, sshTarget: "-oProxyCommand=bad" }]), JSON.stringify([host, host])]) {
    writeFileSync(file, bad);
    expect(() => revokeRemoteHost(state, host.hostId)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(bad);
  }
});

test("only the exact project can open a pinned stdio tunnel, and revocation invalidates saved arguments", async () => {
  const host = pairRemoteHost(state, { ...input, port: 2222 });
  const empty = pairRemoteHost(state, { ...input, sshTarget: "second.example", allowedProjects: [] });
  const transport = { lookup, exec: async () => keys };
  for (const [id, project] of [[host.hostId, "front"], [empty.hostId, "frontend"]] as const) {
    await expect(buildHardenedSshTunnelArgs(state, id, project, transport)).rejects.toMatchObject({ reason: "project-denied" });
  }
  const args = await buildHardenedSshTunnelArgs(state, host.hostId, "frontend", transport);
  const pin = join(dir, host.hostId + ".known_hosts");
  expect(args.slice(0, 5)).toEqual(["-F", "/dev/null", "-T", "-p", "2222"]);
  expect(args.slice(-4)).toEqual(["-W", "127.0.0.1:47123", "--", input.sshTarget]);
  expect(args).toEqual(expect.arrayContaining(["StrictHostKeyChecking=yes", 'UserKnownHostsFile="' + pin + '"',
    "GlobalKnownHostsFile=/dev/null", "HostKeyAlias=" + host.hostId, "HostName=192.0.2.20", "ForwardAgent=no",
    "PermitLocalCommand=no", "BatchMode=yes", "ClearAllForwardings=yes", "IdentitiesOnly=yes", "ControlMaster=no"]));
  expect(readFileSync(pin, "utf8")).toBe(host.hostId + " " + key + "\n");
  expect(statSync(pin).mode & 0o777).toBe(0o600);
  writeFileSync(pin, "* " + key + "\n");
  await expect(buildHardenedSshTunnelArgs(state, host.hostId, "frontend", transport)).rejects.toThrow();
  rmSync(pin);
  symlinkSync(file, pin);
  await expect(buildHardenedSshTunnelArgs(state, host.hostId, "frontend", transport)).rejects.toThrow();
  revokeRemoteHost(state, host.hostId);
  await expect(buildHardenedSshTunnelArgs(state, host.hostId, "frontend", transport)).rejects.toMatchObject({ reason: "revoked" });
  expect((await probeRemoteHostStatus(state, host.hostId, transport)).availability).toBe("revoked");
});

test("only a verified SSH connection and one valid status event advance last seen", async () => {
  const { hostId } = pairRemoteHost(state, input);
  const calls: Parameters<typeof run>[] = [];
  const exec: typeof run = async (...args) => {
    calls.push(args);
    return args[0] === "/usr/bin/ssh-keyscan" ? keys : result(reply);
  };
  const seen = "2027-01-01T00:00:00.000Z";
  const probe = await probeRemoteHostStatus(state, hostId, { lookup, exec }, () => new Date(seen));
  expect(probe).toMatchObject({ availability: "available", capabilities: event.event.capabilities, lastSeenAt: seen });
  expect(calls.map(([file]) => file)).toEqual(["/usr/bin/ssh-keyscan", "/usr/bin/ssh"]);
  for (const [, , options] of calls) expect(resolveChildEnv(options!)).toEqual({ LC_ALL: "C" });
  expect(calls[1]![2]!.stdin).toBe('{"v":1,"kind":"status"}\n');
  expect(JSON.stringify(calls)).not.toContain("frontend");
  for (const answer of [result(reply, 255), result(reply + reply), result("private text"), result(JSON.stringify({ ...event, v: 2 }) + "\n"),
    result(JSON.stringify({ ...event, event: { ...event.event, capabilities: ["status", "status"] } }) + "\n")]) {
    const failed = await probeRemoteHostStatus(state, hostId, { lookup, exec: async file => file.endsWith("keyscan") ? keys : answer });
    expect(failed).toMatchObject({ availability: "unavailable", lastSeenAt: probe.lastSeenAt });
    expect(JSON.stringify(failed)).not.toContain("private");
  }
});

test("a refused address, wrong host key or concurrent revocation prevents authentication or a stale success", async () => {
  const { hostId } = pairRemoteHost(state, input);
  const programs: string[] = [];
  const exec: typeof run = async file => { programs.push(file); return result("host ssh-ed25519 YWJj\n"); };
  await probeRemoteHostStatus(state, hostId, { lookup: async () => ["192.0.2.20", "127.0.0.1"], exec });
  expect(programs).toEqual([]);
  expect(await probeRemoteHostStatus(state, hostId, { lookup, exec })).toMatchObject({ reason: "host-key-mismatch" });
  expect(programs).toEqual(["/usr/bin/ssh-keyscan"]);
  const other = pairRemoteHost(state, { ...input, sshTarget: "second.example" });
  const cancelled = await probeRemoteHostStatus(state, other.hostId, { lookup, exec: async file => {
    programs.push(file);
    revokeRemoteHost(state, other.hostId);
    return keys;
  } });
  expect(cancelled.availability).toBe("revoked");
  expect(programs).toEqual(["/usr/bin/ssh-keyscan", "/usr/bin/ssh-keyscan"]);
  const stale = await probeRemoteHostStatus(state, hostId, { lookup, exec: async file => {
    if (file.endsWith("keyscan")) return keys;
    revokeRemoteHost(state, hostId);
    return result(reply);
  } });
  expect(stale).toMatchObject({ availability: "revoked", lastSeenAt: null, capabilities: [] });
  expect(getRemoteHost(state, hostId).status).toBe("revoked");
});
