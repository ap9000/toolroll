import { HOST_HELP } from "./cli-help.js";
import { checkedEnvelopeJson as envelopeJson } from "./contracts/cli.js";
import { envValue, isLeadTokenEnvName } from "./names.js";
import {
  listRemoteHosts, pairRemoteHost, probeRemoteHostStatus, RemoteHostError, revokeRemoteHost,
  type RemoteExecutionHost,
} from "./remote-hosts.js";
import { machineActing } from "./scope.js";

function parsePair(args: string[]) {
  const usage = new RemoteHostError("usage", "Use toolroll host pair <user@host> --label <name> --host-key <SHA256:fingerprint> [--port <port>] [--project <id>].");
  const [sshTarget, ...flags] = args;
  if (!sshTarget || sshTarget.startsWith("-")) throw usage;
  let label: string | undefined, hostKeyFingerprint: string | undefined, port: number | undefined;
  const allowedProjects: string[] = [];
  for (let i = 0; i < flags.length; i += 2) {
    const value = flags[i + 1];
    if (!value || value.startsWith("-")) throw usage;
    if (flags[i] === "--label" && label === undefined) label = value;
    else if (flags[i] === "--host-key" && hostKeyFingerprint === undefined) hostKeyFingerprint = value;
    else if (flags[i] === "--port" && port === undefined) {
      if (!/^[1-9]\d{0,4}$/.test(value)) throw usage;
      const parsed = Number(value);
      if (parsed < 1 || parsed > 65535) throw usage;
      port = parsed;
    } else if (flags[i] === "--project") allowedProjects.push(value);
    else throw usage;
  }
  if (!label || !hostKeyFingerprint) throw usage;
  return { sshTarget, label, hostKeyFingerprint, allowedProjects, ...(port !== undefined ? { port } : {}) };
}

const describe = (host: RemoteExecutionHost) => `${host.label} (${host.sshTarget})  ${host.hostId}`;
const empty = "No hosts paired. Run toolroll host pair --help to add one.";

export async function runRemoteHostCommand(
  argv: readonly string[], write: (line: string) => void, stateDir: string, probe = probeRemoteHostStatus,
): Promise<number> {
  const json = argv.includes("--json");
  const [verb, ...args] = argv.filter(value => value !== "--json");
  const command = verb && ["pair", "list", "status", "revoke"].includes(verb) ? "host " + verb : "host";
  const answer = (code: number, text: string, data: Record<string, unknown>) => {
    write(json ? envelopeJson({ ok: code === 0, command, ...data }) : text);
    return code;
  };
  const fail = (code: number, reason: string, message: string) => answer(code, message, { reason, message });
  if (argv.includes("--help") || argv.includes("-h")) return answer(0, HOST_HELP, { help: HOST_HELP });
  if (machineActing() || Object.keys(process.env).some(isLeadTokenEnvName) || envValue(process.env, "REMOTE_TOKEN") !== undefined) {
    return fail(3, "person-only", "Manage hosts from a local terminal without a lead or remote token.");
  }
  try {
    if (verb === "pair") {
      const host = pairRemoteHost(stateDir, parsePair(args));
      return answer(0, `Paired ${host.label} (${host.sshTarget}). Check the connection with toolroll host status ${host.hostId}.`, { host });
    }
    if (verb === "list" && args.length === 0) {
      const hosts = listRemoteHosts(stateDir);
      return answer(0, hosts.map(host => `${describe(host)}  ${host.status}`).join("\n") || empty, { hosts });
    }
    const [id] = args;
    if (args.length > 1 || id?.startsWith("-")) return fail(2, "usage", "Use toolroll host --help to see the commands.");
    if (verb === "revoke" && id) {
      const host = revokeRemoteHost(stateDir, id);
      return answer(0, `Revoked ${describe(host)}.`, { host });
    }
    if (verb === "status" && id !== "") {
      const ids = id === undefined ? listRemoteHosts(stateDir).map(host => host.hostId) : [id];
      const hosts: Awaited<ReturnType<typeof probe>>[] = new Array(ids.length);
      let next = 0;
      async function worker() {
        for (let index = next++; index < ids.length; index = next++) {
          hosts[index] = await probe(stateDir, ids[index]!);
        }
      }
      await Promise.all(Array.from({ length: Math.min(ids.length, 4) }, worker));
      const lines = hosts.map(host => `${describe(host)}  ${host.availability === "unavailable" ? host.message : host.availability}`);
      const failed = hosts.find(host => host.availability === "unavailable");
      if (failed) return answer(3, lines.join("\n"), { hosts, reason: failed.reason, message: failed.message });
      if (id && hosts[0]?.availability === "revoked") {
        return answer(3, lines.join("\n"), { hosts, reason: "revoked", message: "This host has been revoked." });
      }
      return answer(0, lines.join("\n") || empty, { hosts });
    }
    return fail(2, "usage", "Use toolroll host --help to see the commands.");
  } catch (error) {
    if (error instanceof RemoteHostError) return fail(error.reason === "usage" ? 2 : 3, error.reason, error.message);
    return fail(1, "host-registry", "Could not use the host registry. Check the state folder and its permissions.");
  }
}
