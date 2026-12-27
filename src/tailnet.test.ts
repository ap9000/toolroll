import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expect, test } from "vitest";
import { pathCli, readTailnetNames, readTailnetStatus, runsMacApp, tailnetNamesOf, type TailnetHost } from "./tailnet.js";

const status = (body: unknown) => JSON.stringify(body);
const UTUN = { utun4: [{ family: "IPv4" as const, address: "100.101.102.103", internal: false, netmask: "255.255.255.255", mac: "00:00:00:00:00:00", cidr: "100.101.102.103/32" }] };

/** A host whose every answer is given; `ran` records each command it was asked to start. */
function host(over: Partial<TailnetHost> = {}): TailnetHost & { ran: string[] } {
  const ran: string[] = [];
  return {
    ran, platform: "darwin", cli: () => null, interfaces: () => ({}), appInstalled: () => false, reverse: async () => [], forward: async () => [],
    ...over,
    run: async (file, args, options) => { ran.push(file); return over.run === undefined ? { code: null, stdout: "", notFound: true } : over.run(file, args, options); },
  };
}

test("this computer's tailnet names: the full MagicDNS name, then its short form, only while Tailscale runs", () => {
  expect(tailnetNamesOf(status({ BackendState: "Running", Self: { DNSName: "Alex-Mac.tail1234.ts.net." } }))).toEqual(["alex-mac.tail1234.ts.net", "alex-mac"]);
  expect(tailnetNamesOf(status({ BackendState: "Stopped", Self: { DNSName: "alex-mac.tail1234.ts.net." } }))).toEqual([]);
  expect(tailnetNamesOf(status({ BackendState: "Running", Self: { DNSName: "bad name.ts.net." } }))).toEqual([]);
  expect(tailnetNamesOf("not json")).toEqual([]);
});

test("no Tailscale, or one that fails, is no tailnet", async () => {
  expect(await readTailnetNames(host({ platform: "linux", cli: () => "tailscale" }))).toEqual([]);
  expect(await readTailnetNames(host({ platform: "linux", cli: () => "tailscale", run: async () => ({ code: 1, stdout: "" }) }))).toEqual([]);
  expect(await readTailnetNames(host({ platform: "linux", cli: () => "tailscale", run: async () => { throw new Error("spawn failed"); } }))).toEqual([]);
  expect(await readTailnetNames(host({ platform: "linux", cli: () => "tailscale", run: async () => ({ code: 0, stdout: status({ BackendState: "Running", Self: { DNSName: "box.tail9.ts.net." } }) }) }))).toEqual(["box.tail9.ts.net", "box"]);
});

test("a standalone command line on the PATH answers for names and address", async () => {
  const answer = status({ BackendState: "Running", Self: { DNSName: "box.tail9.ts.net.", TailscaleIPs: ["fd7a::1", "100.70.1.2"] } });
  const mac = host({ cli: () => "/opt/homebrew/bin/tailscale", run: async () => ({ code: 0, stdout: answer }), interfaces: () => UTUN });
  expect(await readTailnetNames(mac)).toEqual(["box.tail9.ts.net", "box"]);
  expect(await readTailnetStatus(mac)).toEqual({ found: true, ipv4: "100.70.1.2" });
  expect(mac.ran).toEqual(["/opt/homebrew/bin/tailscale", "/opt/homebrew/bin/tailscale"]);
});

test("the Mac app's binary is never run: not by its path, a link to it, nor a wrapper script that starts it", () => {
  const dir = mkdtempSync(join(tmpdir(), "tailnet-"));
  const app = join(dir, "Tailscale.app", "Contents", "MacOS");
  mkdirSync(app, { recursive: true });
  const exe = (file: string, body: string) => { writeFileSync(file, body); chmodSync(file, 0o755); };
  exe(join(app, "Tailscale"), "#!/bin/sh\nexit 0\n");
  const [linked, wrapped, standalone] = ["linked", "wrapped", "standalone"].map(one => { const d = join(dir, one); mkdirSync(d); return d; }) as [string, string, string];
  symlinkSync(join(app, "Tailscale"), join(linked, "tailscale"));
  exe(join(wrapped, "tailscale"), "#!/bin/sh\nexec /Applications/Tailscale.app/Contents/MacOS/Tailscale \"$@\"\n");
  exe(join(standalone, "tailscale"), "#!/bin/sh\necho '{}'\n");
  expect(runsMacApp(join(app, "Tailscale"))).toBe(true);
  expect(runsMacApp(join(wrapped, "tailscale"))).toBe(true);
  expect(runsMacApp(join(standalone, "tailscale"))).toBe(false);
  expect(pathCli("darwin", [linked, wrapped].join(delimiter))).toBeNull();
  // One a build could change is never run either.
  expect(pathCli("darwin", standalone)).toBeNull();
  expect(pathCli("darwin", [linked, wrapped, standalone].join(delimiter), () => true)).toMatch(/standalone\/tailscale$/);
  expect(pathCli("darwin", "")).toBeNull();
  expect(pathCli("linux", "")).toBe("tailscale");
});

test("without a command line, a Mac reads its utun address and asks Tailscale's resolver for its name, starting nothing", async () => {
  const asked: string[] = [];
  const mac = host({ interfaces: () => ({ en0: [{ ...UTUN.utun4[0]!, address: "100.64.0.9" }], ...UTUN }),
    reverse: async ip => { asked.push(ip); return ["Box.tail9.ts.net."]; }, forward: async name => { asked.push(name); return ["100.101.102.103"]; } });
  expect(await readTailnetNames(mac)).toEqual(["box.tail9.ts.net", "box"]);
  expect(await readTailnetStatus(mac)).toEqual({ found: true, ipv4: "100.101.102.103" });
  expect(asked).toEqual(["100.101.102.103", "box.tail9.ts.net"]);
  expect(mac.ran).toEqual([]);
});

test("a Mac without a tailnet address, or whose resolver fails or answers badly, has no tailnet names", async () => {
  expect(await readTailnetNames(host({ interfaces: () => UTUN, reverse: async () => { throw new Error("ETIMEOUT"); } }))).toEqual([]);
  expect(await readTailnetNames(host({ interfaces: () => UTUN, reverse: async () => ["bad name.ts.net"] }))).toEqual([]);
  expect(await readTailnetNames(host({ interfaces: () => { throw new Error("no interfaces"); } }))).toEqual([]);
  expect(await readTailnetStatus(host({ interfaces: () => ({ utun4: [{ ...UTUN.utun4[0]!, address: "100.128.0.1" }] }) }))).toEqual({ found: false, ipv4: null });
  expect(await readTailnetStatus(host({ appInstalled: () => true }))).toEqual({ found: true, ipv4: null });
  // A PATH command line that fails still means installed; the Mac reads on without it.
  const failing = host({ cli: () => "/usr/local/bin/tailscale", run: async () => ({ code: 1, stdout: "" }), interfaces: () => UTUN });
  expect(await readTailnetStatus(failing)).toEqual({ found: true, ipv4: "100.101.102.103" });
});

test("a name from the resolver counts only when it is a MagicDNS name whose forward lookup gives back this address", async () => {
  const names = (reverse: string[], forward: (name: string) => Promise<string[]>) => readTailnetNames(host({ interfaces: () => UTUN, reverse: async () => reverse, forward }));
  const ours = async () => ["100.101.102.103"];
  // Another VPN's resolver naming anything else: not a host the console answers to.
  expect(await names(["evil.com."], ours)).toEqual([]);
  expect(await names(["box.tail9.ts.net.evil.com."], ours)).toEqual([]);
  expect(await names(["box.beta.tailscale.net."], ours)).toEqual([]);
  // A MagicDNS-shaped name that points elsewhere, nowhere, or at more than this address.
  expect(await names(["box.tail9.ts.net."], async () => ["100.101.102.104"])).toEqual([]);
  expect(await names(["box.tail9.ts.net."], async () => { throw new Error("ENOTFOUND"); })).toEqual([]);
  expect(await names(["box.tail9.ts.net."], async () => ["100.101.102.103", "203.0.113.9"])).toEqual([]);
  // Confirmed: the full name, then its short form; a rejected name before it doesn't stop it.
  expect(await names(["evil.com.", "Box.tail9.ts.net."], ours)).toEqual(["box.tail9.ts.net", "box"]);
  // Rejected names still leave the address for phone access.
  expect(await readTailnetStatus(host({ interfaces: () => UTUN, reverse: async () => ["evil.com."] }))).toEqual({ found: true, ipv4: "100.101.102.103" });
});

test("tests never reach this computer's own Tailscale: TOOLROLL_TAILNET=off reads nothing", async () => {
  expect(process.env.TOOLROLL_TAILNET).toBe("off");
  expect(await readTailnetNames()).toEqual([]);
  expect(await readTailnetStatus()).toEqual({ found: false, ipv4: null });
});
