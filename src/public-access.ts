/**
 * Serving on a real domain (remote team, phase 3): which requests arrived safely enough to carry an API token,
 * and when the console sends Strict-Transport-Security. Pure rules over what the socket and the one trusted proxy
 * say; serve.ts applies them right after its Host check, and `toolroll serve check-public` probes for them.
 *
 * Trust comes from the socket first. Only a LOOPBACK peer is the documented same-host TLS proxy (Caddy, Cloudflare
 * Tunnel), and only then are X-Forwarded-For (its last hop, via serve.ts's joinSourceOf) and X-Forwarded-Proto
 * believed. Any other peer's forwarded headers are ignored: it reached us over plain HTTP from where it stands.
 */

import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";

/** One year, this exact host only: no includeSubDomains, no preload, so sibling names are never pinned. */
export const HSTS_VALUE = "max-age=31536000";

/** What a token-bearing request over plain HTTP from elsewhere is told. */
export const USE_HTTPS =
  "Use HTTPS. API tokens are accepted over plain HTTP only from this computer or your tailnet; connect with the server's https:// address.";

/** IPv4 dotted quad from an IPv4 or IPv4-mapped IPv6 address, else null. */
function ipv4Of(address: string): number[] | null {
  const bare = address.replace(/^::ffff:/i, "");
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (match === null) return null;
  const parts = match.slice(1).map(Number);
  return parts.every(part => part <= 255) ? parts : null;
}

/** Strips brackets and an IPv6 zone so `[::1]` and `fe80::1%en0` compare as addresses. */
const bareAddress = (address: string): string => address.trim().replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "").toLowerCase();

/**
 * The exact loopback peers serve.ts trusts as the same-host proxy (joinSourceOf, fromThisComputer). Not all of
 * 127/8: a proxy listening on 127.0.0.2 must not make public callers look like this computer.
 */
export const LOOPBACK_PEERS: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** One of LOOPBACK_PEERS (brackets, an IPv6 zone and case ignored). The only loopback test that grants trust. */
export function isLoopbackPeer(address: string): boolean {
  return LOOPBACK_PEERS.has(bareAddress(address));
}

/** 127.0.0.0/8, ::1 and their IPv4-mapped forms. For naming hosts only (public-check.ts); trust uses isLoopbackPeer. */
export function isLoopbackAddress(address: string): boolean {
  const bare = bareAddress(address);
  const v4 = ipv4Of(bare);
  if (v4 !== null) return v4[0] === 127;
  return bare === "::1" || bare === "0:0:0:0:0:0:0:1";
}

/** Tailscale's ranges: 100.64.0.0/10 (and its IPv4-mapped form) and fd7a:115c:a1e0::/48. */
export function isTailnetAddress(address: string): boolean {
  const bare = bareAddress(address);
  const v4 = ipv4Of(bare);
  if (v4 !== null) return v4[0] === 100 && v4[1]! >= 64 && v4[1]! <= 127;
  return /^fd7a:115c:a1e0(:|$)/.test(bare);
}

/** Normalized IP address for set comparisons (strips brackets, IPv6 zone, and IPv4-mapped `::ffff:` prefix). */
export function normalizeIpAddress(address: string): string {
  const bare = bareAddress(address);
  return bare.startsWith("::ffff:") && ipv4Of(bare) !== null ? bare.slice("::ffff:".length) : bare;
}

/** Interface names Tailscale uses (macOS/BSD `utun*`, Linux `tailscale*`). */
const TAILSCALE_INTERFACE_NAME = /^(utun\d+|tailscale\d*)$/i;

/**
 * Tailscale addresses currently bound to a Tailscale interface on this host.
 * Respects `TOOLROLL_TAILNET=off` when no explicit `interfaces` seam is passed so tests never read the host's tailnet.
 */
export function tailnetInterfaceAddresses(interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>): ReadonlySet<string> {
  if (interfaces === undefined && (process.env.TOOLROLL_TAILNET ?? "").trim().toLowerCase() === "off") {
    return new Set();
  }
  const found = new Set<string>();
  try {
    const map = (interfaces ?? networkInterfaces)();
    for (const [name, entries] of Object.entries(map)) {
      if (!TAILSCALE_INTERFACE_NAME.test(name)) continue;
      for (const info of entries ?? []) {
        if (isTailnetAddress(info.address)) {
          found.add(normalizeIpAddress(info.address));
        }
      }
    }
  } catch {
    return new Set();
  }
  return found;
}

/** How one request reached the server, as far as it can be proved. */
export type Transport = {
  /** The caller's address: the socket peer, or the trusted proxy's last X-Forwarded-For hop. */
  source: string;
  /** Proved to have arrived over HTTPS at a same-host proxy. */
  https: boolean;
  /** The caller is this computer or a tailnet address (WireGuard already encrypts it). */
  privatePath: boolean;
};

/** The last value of a possibly repeated, comma-separated header (the one the trusted proxy itself set). */
const lastValue = (header: string | string[] | undefined): string => {
  const joined = Array.isArray(header) ? header.join(",") : header ?? "";
  return joined.split(",").pop()?.trim().toLowerCase() ?? "";
};

/**
 * The request's transport from its socket peer, the source serve.ts's joinSourceOf derived (`fwd:<hop>` only for a
 * loopback peer) and the proxy headers. A loopback peer that forwards with `Forwarded` but no X-Forwarded-For names
 * no caller we can read, so it is not treated as this computer.
 */
export function transportOf(request: {
  peer: string | undefined;
  joinSource: string;
  forwardedProto: string | string[] | undefined;
  forwarded: string | string[] | undefined;
}): Transport {
  const peer = request.peer ?? "";
  if (!isLoopbackPeer(peer)) {
    return { source: peer, https: false, privatePath: isTailnetAddress(peer) };
  }
  const relayed = request.joinSource.startsWith("fwd:");
  const source = relayed ? request.joinSource.slice(4) : peer;
  const https = lastValue(request.forwardedProto) === "https";
  if (!relayed && request.forwarded !== undefined) return { source: "unknown", https, privatePath: false };
  return { source, https, privatePath: isLoopbackPeer(source) || isTailnetAddress(source) };
}

/** The OAuth endpoints that hand out, consent to or take back a token (mcp-oauth.ts; revoke is reserved). Discovery stays public. */
const OAUTH_TOKEN_PATHS: ReadonlySet<string> = new Set(["/oauth/authorize", "/oauth/token", "/oauth/register", "/oauth/revoke"]);

/** Requests that carry, or exist to carry, an API token: the remote CLI, the MCP gateway, MCP sign-in, and any bearer credential. */
export function carriesToken(pathname: string, authorization: string | undefined): boolean {
  if (pathname === "/api/cli" || pathname.startsWith("/api/cli/") || pathname === "/mcp" || pathname.startsWith("/mcp/")) return true;
  if (OAUTH_TOKEN_PATHS.has(pathname.replace(/\/+$/, "") || "/")) return true;
  return authorization !== undefined && /^bearer\s/i.test(authorization);
}

/** The refusal for a token sent over plain HTTP from outside this computer and the tailnet, else null. */
export function plainHttpRefusal(transport: Transport, pathname: string, authorization: string | undefined): string | null {
  if (transport.https || transport.privatePath) return null;
  return carriesToken(pathname, authorization) ? USE_HTTPS : null;
}

/** The Strict-Transport-Security value for a request to the configured public https host that arrived over HTTPS. */
export function hstsFor(publicHost: string | null, host: string | undefined, transport: Transport): string | null {
  return publicHost !== null && host === publicHost && transport.https ? HSTS_VALUE : null;
}

/** Any forwarding header at all (Forwarded, X-Forwarded-*, X-Real-IP, Via, Tailscale-User-*, …): a sign of a proxy in front. */
const PROXY_HEADER = /^(forwarded|via|x-forwarded-.+|x-real-ip|x-client-ip|x-original-.+|x-cluster-client-ip|true-client-ip|cf-connecting-ip|fastly-client-ip|x-proxyuser-ip|tailscale-user-.+)$/i;

/** This computer, and nothing in front of it: a loopback peer that names a loopback address, with no sign of a proxy —
 * any forwarding header at all disqualifies the request. serve.ts's fromThisComputer, and guards.ts's check on every
 * request a local owner's session makes (local-owner slice 0), read it here. */
export function requestFromThisComputer(request: { socket: { remoteAddress?: string | undefined }; headers: Record<string, string | string[] | undefined> }): boolean {
  const peer = request.socket.remoteAddress ?? "";
  if (!LOOPBACK_PEERS.has(peer)) return false;
  for (const name of Object.keys(request.headers)) if (PROXY_HEADER.test(name)) return false;
  const host = request.headers["host"];
  return /^(localhost|127\.0\.0\.1|\[::1\]):[0-9]{1,5}$/.test(typeof host === "string" ? host : "");
}

/** Whether a host (with or without its port) is this tailnet's own: a MagicDNS name under ts.net, or a tailnet address. */
function isTailnetHost(host: string): boolean {
  const bare = host.replace(/^\[|\](:\d+)?$/g, "").replace(/:\d+$/, "").toLowerCase();
  return bare.endsWith(".ts.net") || isTailnetAddress(bare);
}

/** CDN / public-proxy headers that disqualify a loopback peer from being trusted as local Tailscale Serve. */
const PUBLIC_PROXY_HEADER = /^(cf-connecting-ip|fastly-client-ip|true-client-ip|x-cluster-client-ip)$/i;
const TAILSCALE_LOGIN = /^[a-z0-9._@+-]{1,254}$/i;

/** Verified transport classification for fast-owner authorization (Codex slice B finding 2b). */
export type FastOwnerTransport =
  | { readonly kind: "loopback" }
  | { readonly kind: "tailscale-serve"; readonly userLogin: string }
  | { readonly kind: "tailscale-direct"; readonly peerAddress: string; readonly localAddress: string }
  | { readonly kind: "other" };

export type FastTransportRequest = {
  socket: { remoteAddress?: string | undefined; localAddress?: string | undefined };
  headers: Record<string, string | string[] | undefined>;
};

export type FastTransportOptions = {
  /** Public HTTPS host (never trusted as Tailscale Serve even if a reverse proxy sits on loopback). */
  publicHost?: string | null;
  /** Tailnet addresses on this computer's Tailscale interface(s); defaults to `tailnetInterfaceAddresses()`. */
  tailnetAddresses?: ReadonlySet<string> | (() => ReadonlySet<string>);
};

/**
 * Classify a request's transport for fast-owner authority from socket facts alone:
 * 1. Direct loopback from this computer with no proxy headers (`requestFromThisComputer`).
 * 2. Tailscale Serve: loopback peer + single `Tailscale-User-Login` header (excluding public HTTPS host / CDN headers).
 *    Caller MUST still verify `userLogin` matches a Tailscale login the owner registered (`fastOwnerMay`).
 * 3. Direct Tailscale peer: peer in `100.64.0.0/10` or `fd7a:115c:a1e0::/48` AND local socket address is an address
 *    assigned to a Tailscale interface on this computer, with no proxy headers.
 * 4. Anything else (public HTTPS, LAN, spoofing, wrong interface): `{ kind: "other" }`.
 */
export function fastTransportOf(request: FastTransportRequest, options: FastTransportOptions = {}): FastOwnerTransport {
  const peer = request.socket.remoteAddress ?? "";
  if (isLoopbackPeer(peer)) {
    const rawHost = typeof request.headers["host"] === "string" ? request.headers["host"].trim().toLowerCase() : "";
    const pubHost = options.publicHost?.trim().toLowerCase() ?? null;
    if (pubHost !== null && pubHost !== "" && rawHost === pubHost) return { kind: "other" };
    for (const name of Object.keys(request.headers)) {
      if (PUBLIC_PROXY_HEADER.test(name)) return { kind: "other" };
    }
    const rawLogin = request.headers["tailscale-user-login"];
    if (rawLogin !== undefined) {
      // With public ingress configured (a public host, not this tailnet's own name), a proxy on loopback could forward a
      // forged login under a rewritten Host: Serve's header is then never trusted (the owner signs in with the normal
      // proofs). A tailnet name (*.ts.net) or address as the console's host is Tailscale Serve itself, not public ingress.
      if (pubHost !== null && pubHost !== "" && !isTailnetHost(pubHost)) return { kind: "other" };
      // tailscaled forwards the tailnet client's address; any other forwarding evidence (a public client, a chain of
      // proxies) is not Tailscale Serve.
      const forwarded = request.headers["x-forwarded-for"];
      if (forwarded !== undefined) {
        const hops = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded).split(",").map(one => one.trim()).filter(Boolean);
        if (hops.length !== 1 || !isTailnetAddress(hops[0]!)) return { kind: "other" };
      }
      if (typeof rawLogin === "string") {
        const login = rawLogin.trim().toLowerCase();
        if (TAILSCALE_LOGIN.test(login)) return { kind: "tailscale-serve", userLogin: login };
      }
      return { kind: "other" };
    }
    if (requestFromThisComputer(request)) return { kind: "loopback" };
    return { kind: "other" };
  }
  if (isTailnetAddress(peer)) {
    for (const name of Object.keys(request.headers)) {
      if (PROXY_HEADER.test(name)) return { kind: "other" };
    }
    const local = request.socket.localAddress ?? "";
    if (!isTailnetAddress(local)) return { kind: "other" };
    const localNorm = normalizeIpAddress(local);
    const known = typeof options.tailnetAddresses === "function"
      ? options.tailnetAddresses()
      : (options.tailnetAddresses ?? tailnetInterfaceAddresses());
    if (!known.has(localNorm)) return { kind: "other" };
    return { kind: "tailscale-direct", peerAddress: normalizeIpAddress(peer), localAddress: localNorm };
  }
  return { kind: "other" };
}

/**
 * Whether a request arrived over verified Tailscale:
 * - Tailscale Serve (loopback peer with `Tailscale-User-Login` matching one of `registeredLogins`), OR
 * - Direct Tailscale peer in 100.64.0.0/10 or fd7a:115c:a1e0::/48 received on a Tailscale interface.
 */
export function requestFromTailscale(
  request: FastTransportRequest,
  options: FastTransportOptions & { registeredLogins?: readonly string[] } = {},
): boolean {
  const t = fastTransportOf(request, options);
  if (t.kind === "tailscale-direct") return true;
  if (t.kind === "tailscale-serve") {
    return (options.registeredLogins ?? []).some(one => one.trim().toLowerCase() === t.userLogin);
  }
  return false;
}
