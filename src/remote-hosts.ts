/** Local pairing records only. The other machine owns its credentials, permissions and run history. */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { acquireDeploymentLock } from "./deploy-lock.js";
import { run } from "./exec.js";
import { addressRefused, lookupAll, type Lookup } from "./remote-destination.js";
import type { RunHostEvent } from "./run-host.js";
import { ensurePrivateStateFolder } from "./runner-process.js";

// -W carries just this stdio stream. No local listener, remote shell or operator-supplied socket path.
const ENDPOINT = "127.0.0.1:47123";
const MAX_BYTES = 1024 * 1024;
const project = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const capabilities = z.array(z.enum(["status", "run-host-v1"])).max(2).refine(list => new Set(list).size === list.length);
const target = z.string().max(320).refine(value => {
  const parts = /^(?:[a-zA-Z_][a-zA-Z0-9_.-]{0,63}@)?([a-zA-Z0-9.-]+)$/.exec(value);
  const name = parts?.[1];
  return name !== undefined && name.length <= 253 && name.split(".").every(part =>
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part))
    && (isIP(name) === 0 || !addressRefused(name));
});
const fields = z.strictObject({
  label: z.string().trim().min(1).max(80).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u),
  sshTarget: target,
  port: z.int().min(1).max(65535),
  hostKeyFingerprint: z.string().regex(/^SHA256:[a-zA-Z0-9+/]{42}[AEIMQUYcgkosw048]$/),
  remoteSocketPath: z.literal(ENDPOINT),
  allowedProjects: z.array(project).max(128),
});
const pairing = fields.extend({
  port: fields.shape.port.default(22), remoteSocketPath: fields.shape.remoteSocketPath.default(ENDPOINT),
  allowedProjects: fields.shape.allowedProjects.default([]),
});
const record = fields.extend({
  hostId: z.uuid(), status: z.enum(["paired", "revoked"]), pairedAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime().nullable(), capabilities,
});
export type RemoteExecutionHost = z.output<typeof record>;
const registry = z.array(record).refine(hosts => new Set(hosts.map(host => host.hostId)).size === hosts.length);

export class RemoteHostError extends Error {
  constructor(readonly reason: "usage" | "unknown-host" | "revoked" | "duplicate" | "project-denied" | "host-key-mismatch" | "unavailable", message: string) {
    super(message);
  }
}

function ensureStateDir(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (realpathSync(path) !== path) throw Error("Unsafe state folder.");
    return;
  }
  ensureStateDir(dirname(path));
  ensurePrivateStateFolder(path, "state");
}

function folder(stateDir: string): string {
  const root = resolve(stateDir);
  if (root !== stateDir) throw Error("Expected a canonical state folder.");
  ensureStateDir(root);
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) {
    throw Error("Unsafe state folder.");
  }
  const dir = join(root, "remote-hosts");
  ensurePrivateStateFolder(dir, "remote host");
  return dir;
}

function readPrivate(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_BYTES) {
      throw Error("Unsafe host file.");
    }
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

function replace(path: string, data: string): void {
  if (Buffer.byteLength(data) > MAX_BYTES) throw Error("Host file too large.");
  const temp = path + "." + randomUUID();
  const fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
    const dir = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { rmSync(temp, { force: true }); }
}

export function listRemoteHosts(stateDir: string): RemoteExecutionHost[] {
  const text = readPrivate(join(folder(stateDir), "hosts.json"));
  return text === null ? [] : registry.parse(JSON.parse(text));
}

// Reuse the process-death-safe OS lock. No tables or host records go in the lock file.
function withRegistryLock<T>(stateDir: string, work: (file: string) => T): T {
  const file = join(folder(stateDir), "hosts.json");
  const existing = lstatSync(file + ".lock.sqlite", { throwIfNoEntry: false });
  if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== process.getuid?.() || (existing.mode & 0o777) !== 0o600)) {
    throw Error("Unsafe host lock.");
  }
  const lock = acquireDeploymentLock(file);
  try {
    lock.assertHeld(file);
    return work(file);
  } finally { lock.release(); }
}

function change(stateDir: string, edit: (hosts: RemoteExecutionHost[]) => RemoteExecutionHost): RemoteExecutionHost {
  return withRegistryLock(stateDir, file => {
    const hosts = listRemoteHosts(stateDir);
    const before = JSON.stringify(hosts);
    const result = edit(hosts);
    const after = JSON.stringify(registry.parse(hosts));
    if (after !== before) replace(file, after);
    return result;
  });
}

function find(hosts: RemoteExecutionHost[], id: string): RemoteExecutionHost {
  const host = hosts.find(one => one.hostId === id);
  if (!host) throw new RemoteHostError("unknown-host", "Unknown host. Run toolroll host list to find its ID.");
  return host;
}

export function getRemoteHost(stateDir: string, id: string): RemoteExecutionHost {
  return find(listRemoteHosts(stateDir), id);
}

export function pairRemoteHost(stateDir: string, input: z.input<typeof pairing>, now = () => new Date()): RemoteExecutionHost {
  const parsed = pairing.safeParse(input);
  if (!parsed.success) throw new RemoteHostError("usage", "Check the SSH target, label, SHA256 fingerprint and project IDs.");
  const host = parsed.data;
  host.sshTarget = host.sshTarget.replace(/[^@]+$/, name => name.toLowerCase());
  host.allowedProjects = [...new Set(host.allowedProjects)];
  return change(stateDir, hosts => {
    if (hosts.some(h => h.status === "paired" && h.sshTarget === host.sshTarget && h.port === host.port)) {
      throw new RemoteHostError("duplicate", "This SSH target is already paired. Revoke it before changing its key or projects.");
    }
    const added = record.parse({ ...host, hostId: randomUUID(), pairedAt: now().toISOString(),
      status: "paired", lastSeenAt: null, capabilities: [] });
    hosts.push(added);
    return added;
  });
}

const pinFile = (dir: string, id: string) => join(dir, id + ".known_hosts");

export function revokeRemoteHost(stateDir: string, id: string): RemoteExecutionHost {
  return change(stateDir, hosts => {
    const host = find(hosts, id);
    host.status = "revoked";
    rmSync(pinFile(folder(stateDir), host.hostId), { force: true });
    return host;
  });
}

function active(host: RemoteExecutionHost): RemoteExecutionHost {
  if (host.status !== "paired") throw new RemoteHostError("revoked", "This host has been revoked.");
  return host;
}

// A fingerprint isn't a known_hosts entry. Only use the public key whose wire bytes match the operator's pin.
// Never copy the server-supplied name, comments, markers or extra keys into OpenSSH's trust file.
function knownHost(host: RemoteExecutionHost, output: string): string {
  for (const line of output.split(/\r?\n/)) {
    const match = /^\S+ (ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([a-zA-Z0-9+/]+={0,2})$/.exec(line);
    if (!match) continue;
    const blob = Buffer.from(match[2]!, "base64");
    const fingerprint = "SHA256:" + createHash("sha256").update(blob).digest("base64").slice(0, -1);
    if (fingerprint === host.hostKeyFingerprint && blob.toString("base64") === match[2]) {
      return host.hostId + " " + match[1] + " " + match[2] + "\n";
    }
  }
  throw new RemoteHostError("host-key-mismatch", "The SSH host key did not match. Verify the fingerprint on the other computer.");
}

const statusOnly = Symbol("status");
type Transport = { lookup?: Lookup; exec?: typeof run };
const options = { cwd: "/", envAllowlist: [], env: { LC_ALL: "C" }, timeoutMs: 10_000, maxBuffer: 32 * 1024 };
const unavailable = () => new RemoteHostError("unavailable", "Host unavailable. Check SSH and the remote Toolroll service.");

/** Re-read the pairing after network I/O. Only the fixed status request can omit a project. */
export async function buildHardenedSshTunnelArgs(stateDir: string, id: string, projectId: string | typeof statusOnly, transport: Transport = {}): Promise<string[]> {
  const host = active(getRemoteHost(stateDir, id));
  if (projectId !== statusOnly && !host.allowedProjects.includes(projectId)) {
    throw new RemoteHostError("project-denied", "This host isn't paired for that project.");
  }
  const name = host.sshTarget.split("@").at(-1)!;
  const addresses = await (transport.lookup ?? lookupAll)(name).catch(() => []);
  if (!addresses.length || addresses.some(addressRefused)) throw unavailable();
  const address = addresses[0]!;
  const scan = await (transport.exec ?? run)("/usr/bin/ssh-keyscan", ["-T", "5", "-p", String(host.port), "--", address], options);
  if (scan.code !== 0 || !scan.stdout.trim()) throw unavailable();
  const line = knownHost(host, scan.stdout);
  const dir = folder(stateDir);
  const file = pinFile(dir, host.hostId);
  if (/["\\%$\p{C}]/u.test(file)) throw Error("Unsafe SSH configuration path.");
  withRegistryLock(stateDir, () => {
    const current = active(getRemoteHost(stateDir, id));
    if (!samePairing(host, current)) throw unavailable();
    const saved = readPrivate(file);
    if (saved === null) replace(file, line);
    if (readPrivate(file) !== line) throw Error("Unexpected SSH pin file.");
  });
  return ["-F", "/dev/null", "-T", "-p", String(host.port), ...[
    "StrictHostKeyChecking=yes", 'UserKnownHostsFile="' + file + '"', "GlobalKnownHostsFile=/dev/null",
    "HostKeyAlias=" + host.hostId, "HostName=" + address, "CheckHostIP=no", "VerifyHostKeyDNS=no", "UpdateHostKeys=no",
    "BatchMode=yes", "ForwardAgent=no", "IdentityAgent=none", "IdentitiesOnly=yes", "PreferredAuthentications=publickey",
    "PermitLocalCommand=no", "ClearAllForwardings=yes", "ControlMaster=no", "ControlPath=none", "ProxyCommand=none",
    "ForwardX11=no", "ConnectTimeout=5",
  ].flatMap(option => ["-o", option]), "-W", host.remoteSocketPath, "--", host.sshTarget];
}

function samePairing(a: RemoteExecutionHost, b: RemoteExecutionHost): boolean {
  return a.hostId === b.hostId && a.sshTarget === b.sshTarget && a.port === b.port && a.hostKeyFingerprint === b.hostKeyFingerprint
    && a.remoteSocketPath === b.remoteSocketPath && JSON.stringify(a.allowedProjects) === JSON.stringify(b.allowedProjects);
}

const reply = z.strictObject({
  v: z.literal(1), seq: z.int().positive(), at: z.iso.datetime(), kind: z.literal("stream-event"),
  event: z.strictObject({ type: z.literal("host-status"), capabilities }),
});

export async function probeRemoteHostStatus(stateDir: string, id: string, transport: Transport = {}, now = () => new Date()) {
  const host = getRemoteHost(stateDir, id);
  if (host.status === "revoked") return { ...host, availability: "revoked" as const };
  let event: Extract<RunHostEvent, { kind: "stream-event" }> & z.output<typeof reply>;
  try {
    const args = await buildHardenedSshTunnelArgs(stateDir, id, statusOnly, transport);
    const result = await (transport.exec ?? run)("/usr/bin/ssh", args, { ...options, stdin: '{"v":1,"kind":"status"}\n' });
    if (result.code !== 0 || !/^[^\r\n]+\r?\n$/.test(result.stdout)) throw unavailable();
    event = reply.parse(JSON.parse(result.stdout));
  } catch (error) {
    const current = getRemoteHost(stateDir, id);
    if (current.status === "revoked") return { ...current, availability: "revoked" as const };
    const reason = error instanceof RemoteHostError ? error : unavailable();
    return { ...current, availability: "unavailable" as const, reason: reason.reason, message: reason.message };
  }
  const updated = change(stateDir, hosts => {
    const current = find(hosts, id);
    if (current.status === "revoked") return current;
    if (!samePairing(host, current)) throw unavailable();
    current.lastSeenAt = now().toISOString();
    current.capabilities = event.event.capabilities;
    return current;
  });
  return { ...updated, availability: updated.status === "revoked" ? "revoked" as const : "available" as const };
}
