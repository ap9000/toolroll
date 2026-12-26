/**
 * This computer's own names and address on its tailnet, when Tailscale is up: the console answers to its names on its
 * port without an --allow-host, and the phone card names the address to type. Any failure means no tailnet.
 *
 * Read with a standalone `tailscale status --json` on the PATH (spends nothing, changes nothing). The Mac App Store
 * app's binary is never run, not even through a PATH link or wrapper script: run as a command line, the sandboxed app
 * reads the system configuration and macOS pops password and permission prompts. Without a usable command line, a Mac
 * reads the same facts without starting anything: the 100.64/10 address on a utun interface, and its MagicDNS name by
 * a reverse lookup at Tailscale's own resolver (100.100.100.100). Tailscale's local API and its token are never read.
 *
 * Those names become hosts the console answers to, so whatever answers at 100.100.100.100 (another VPN on a 100.64/10
 * utun, say) must not name one: a name is taken only when it is a MagicDNS name (machine.tailnet.ts.net, the only
 * suffix Tailscale documents since beta.tailscale.net ended in 2024) and its forward lookup there gives back exactly
 * this address. Otherwise the address stands and there are no names.
 *
 * `TOOLROLL_TAILNET=off` reads nothing: the tests set it, so no test reaches the developer's own Tailscale.
 */
import { accessSync, closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { delimiter, join } from "node:path";
import { isTailnetIpv4 } from "./companion/paths.js";
import { personPath, sound } from "./program-folders.js";
import { run } from "./exec.js";

type Runner = (file: string, args: readonly string[], options: { timeoutMs: number }) => Promise<{ code: number | null; stdout: string; notFound?: boolean }>;

/** Everything a tailnet read asks of this computer; tests give their own, and nothing real is reached. */
export interface TailnetHost {
  platform: NodeJS.Platform;
  /** The `tailscale` command line to run, or null when there is no usable one. */
  cli(): string | null;
  run: Runner;
  interfaces(): NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Whether the Mac app is installed (its bundle exists). */
  appInstalled(): boolean;
  /** The names Tailscale's resolver gives this address, and the IPv4 addresses it gives a name. */
  reverse(ip: string): Promise<string[]>;
  forward(name: string): Promise<string[]>;
}

const NAME = /^[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))*$/;
const MAGIC_DNS = /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/;
const NONE = { found: false, ipv4: null, names: [] as string[] };

/** The app bundle's binary, or a script that starts it (the app's "Install CLI" writes one): either runs the app. */
export function runsMacApp(file: string): boolean {
  if (file.includes("/Tailscale.app/")) return true;
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const head = Buffer.alloc(4096);
    const text = head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString("latin1");
    return text.startsWith("#!") && text.includes("Tailscale.app");
  } catch {
    return true;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** On a Mac, the first `tailscale` on `path` that isn't the app, by its real path; elsewhere the PATH's `tailscale`. */
export function pathCli(platform: NodeJS.Platform, path = personPath(), safe: (file: string) => boolean = sound): string | null {
  if (platform !== "darwin") return "tailscale";
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    try {
      const file = realpathSync(join(dir, "tailscale"));
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile() && !runsMacApp(file) && safe(file)) return file;
    } catch {
      // Not here.
    }
  }
  return null;
}

/** One question to Tailscale's own resolver, given up after 2 s. */
async function atTailscale(ask: (resolver: Resolver) => Promise<string[]>): Promise<string[]> {
  const resolver = new Resolver({ timeout: 1_500, tries: 1 });
  resolver.setServers(["100.100.100.100"]);
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { resolver.cancel(); reject(new Error("timed out")); }, 2_000); });
  try { return await Promise.race([ask(resolver), deadline]); } finally { clearTimeout(timer); }
}

const SYSTEM: TailnetHost = {
  platform: process.platform,
  cli: () => pathCli(process.platform),
  run,
  interfaces: networkInterfaces,
  appInstalled: () => existsSync("/Applications/Tailscale.app"),
  reverse: ip => atTailscale(resolver => resolver.reverse(ip)),
  forward: name => atTailscale(resolver => resolver.resolve4(name)),
};

/** A MagicDNS name, then its short form (machine.tailnet.ts.net, machine); empty when it isn't a valid name. */
function namesOf(dnsName: string): string[] {
  const full = dnsName.replace(/\.$/, "").toLowerCase();
  if (!NAME.test(full) || full.length > 253) return [];
  const short = full.split(".")[0]!;
  return short === full ? [full] : [full, short];
}

function runningSelf(statusJson: string): { DNSName?: unknown; TailscaleIPs?: unknown } | null {
  let status: unknown;
  try { status = JSON.parse(statusJson); } catch { return null; }
  if (typeof status !== "object" || status === null) return null;
  const body = status as { BackendState?: unknown; Self?: { DNSName?: unknown; TailscaleIPs?: unknown } };
  return body.BackendState === "Running" && typeof body.Self === "object" && body.Self !== null ? body.Self : null;
}

/** The full MagicDNS name first (machine.tailnet.ts.net), then its short form (machine). Empty when Tailscale isn't running. */
export function tailnetNamesOf(statusJson: string): string[] {
  const self = runningSelf(statusJson);
  return typeof self?.DNSName === "string" ? namesOf(self.DNSName) : [];
}

/** This computer's Tailscale IPv4 address (100.64/10) from `tailscale status --json`, or null. */
export function tailnetIpv4Of(statusJson: string): string | null {
  const ips = runningSelf(statusJson)?.TailscaleIPs;
  return Array.isArray(ips) ? ips.find((ip): ip is string => typeof ip === "string" && isTailnetIpv4(ip)) ?? null : null;
}

/** Whether Tailscale is installed here, this computer's Tailscale IPv4 address, and (when asked) its tailnet names. */
async function readTailnet(given: TailnetHost | null, wantNames: boolean): Promise<{ found: boolean; ipv4: string | null; names: string[] }> {
  if (given === null && (process.env.TOOLROLL_TAILNET ?? "").trim().toLowerCase() === "off") return NONE;
  const host = given ?? SYSTEM;
  let found = false;
  try {
    const cli = host.cli();
    if (cli !== null) {
      const answer = await host.run(cli, ["status", "--json"], { timeoutMs: 3_000 });
      if (answer.notFound !== true) {
        found = true;
        if (answer.code === 0) return { found, ipv4: tailnetIpv4Of(answer.stdout), names: tailnetNamesOf(answer.stdout) };
      }
    }
  } catch {
    // No answer from it: read on as if there were none.
  }
  if (host.platform !== "darwin") return { ...NONE, found };
  try {
    let ipv4: string | null = null;
    for (const [name, infos] of Object.entries(host.interfaces())) {
      if (name.startsWith("utun")) ipv4 ??= (infos ?? []).find(info => info.family === "IPv4" && isTailnetIpv4(info.address))?.address ?? null;
    }
    found ||= ipv4 !== null || host.appInstalled();
    if (ipv4 === null || !wantNames) return { found, ipv4, names: [] };
    for (const name of (await host.reverse(ipv4).catch(() => [] as string[])).slice(0, 4)) {
      const candidate = namesOf(name);
      if (candidate.length === 0 || !MAGIC_DNS.test(candidate[0]!)) continue;
      // The short form comes only from a full name whose forward lookup confirmed it.
      const back = await host.forward(candidate[0]!).catch(() => [] as string[]);
      if (back.length === 1 && back[0] === ipv4) return { found, ipv4, names: candidate };
    }
    return { found, ipv4, names: [] };
  } catch {
    return { ...NONE, found };
  }
}

export async function readTailnetNames(host: TailnetHost | null = null): Promise<string[]> {
  return (await readTailnet(host, true)).names;
}

/** Whether Tailscale is installed here (its command line answered at all, the Mac app is installed, or there is a
 * tailnet address) and, when it is up, this computer's Tailscale IPv4 address. Phone access says "Tailscale not found"
 * when it isn't installed. */
export async function readTailnetStatus(host: TailnetHost | null = null): Promise<{ found: boolean; ipv4: string | null }> {
  const { found, ipv4 } = await readTailnet(host, false);
  return { found, ipv4 };
}
