// The deployment's HTTPS console check when this Mac can't resolve its own tailnet name (scripts/deploy-console-probe.mjs).
// Nothing here resolves a real name, reads a real interface, or opens a connection off this machine.
import { describe, expect, test } from 'vitest';
import { createServer } from 'node:net';
import type { NetworkInterfaceInfoIPv4 } from 'node:os';
import { getVia, isTailnetName, ownTailnetAddresses, reachConsole } from '../scripts/deploy-console-probe.mjs';

const URL_TS = 'https://console.example.ts.net/t/task';
const OWN = '100.101.102.103';
const iface = (address: string, extra: Partial<NetworkInterfaceInfoIPv4> = {}): NetworkInterfaceInfoIPv4 => ({ address, family: 'IPv4', internal: false, netmask: '255.255.255.255', mac: '00:00:00:00:00:00', cidr: `${address}/32`, ...extra });
const interfaces = () => ({ utun4: [iface(OWN)], en0: [iface('192.168.1.20')], lo0: [iface('127.0.0.1', { internal: true })] });
const unresolved = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); };
const resolvedOk = async () => ({ address: OWN, family: 4 });
const down = async () => { throw new Error('fetch failed'); };

describe('which names and addresses count', () => {
  test('only tailnet names and this machine\'s own Tailscale IPv4 addresses', () => {
    expect(isTailnetName('console.example.ts.net')).toBe(true);
    expect(isTailnetName('console.test')).toBe(false);
    expect(isTailnetName('ts.net')).toBe(false);
    expect(isTailnetName('evil.ts.net.example.com')).toBe(false);
    expect(ownTailnetAddresses(interfaces())).toEqual([OWN]);
    // CGNAT is 100.64.0.0/10 only; internal and IPv6 addresses never count.
    expect(ownTailnetAddresses({ a: [iface('100.63.0.1'), iface('100.128.0.1'), iface('100.64.0.1', { internal: true }), { ...iface('fd7a:115c:a1e0::1'), family: 'IPv6', scopeid: 0 }] })).toEqual([]);
  });
});

describe('reachConsole', () => {
  test('a console that answers by name is asked only once', async () => {
    const asked: string[] = [];
    const reached = await reachConsole(URL_TS, { fetch: async () => ({ ok: false, status: 303 }), lookup: unresolved, interfaces, via: async (_u: string, a: string) => { asked.push(a); return null; } });
    expect(reached).toMatchObject({ response: { status: 303 }, note: null, cause: null });
    expect(asked).toEqual([]);
  });

  test('this Mac can\'t resolve its own name: the console answers at its own Tailscale address, and the words say so', async () => {
    const asked: Array<[string, string]> = [];
    const reached = await reachConsole(URL_TS, { fetch: down, lookup: unresolved, interfaces, via: async (url: string, address: string) => { asked.push([url, address]); return { ok: false, status: 303 }; } });
    expect(asked).toEqual([[URL_TS, OWN]]);
    expect(reached.response).toMatchObject({ status: 303 });
    expect(reached.note).toContain("this Mac's Tailscale DNS isn't resolving its own name (console.example.ts.net: ENOTFOUND)");
    expect(reached.note).toContain('certificate verified for console.example.ts.net');
  });

  test('not answering at its own address either: the true cause, never "it answers"', async () => {
    const reached = await reachConsole(URL_TS, { fetch: down, lookup: unresolved, interfaces, via: async () => ({ ok: false, status: 502 }) });
    expect(reached.response).toBeNull();
    expect(reached.cause).toContain("this Mac's Tailscale DNS isn't resolving its own name");
    expect(reached.cause).toContain("didn't answer at this Mac's own Tailscale address");
  });

  // Adversarial: the fallback is only for this Mac's own tailnet name failing to resolve, over HTTPS.
  test.each([
    ['the name resolves (the console is really down)', URL_TS, resolvedOk, interfaces],
    ['not a tailnet name', 'https://console.example.com/t/task', unresolved, interfaces],
    ['plain http', 'http://console.example.ts.net/t/task', unresolved, interfaces],
  ])('no fallback when %s', async (_why, url, lookup, ifaces) => {
    const asked: string[] = [];
    const reached = await reachConsole(url, { fetch: down, lookup, interfaces: ifaces, via: async (_u: string, a: string) => { asked.push(a); return { ok: true, status: 200 }; } });
    expect(asked).toEqual([]);
    expect(reached).toMatchObject({ response: null, note: null, cause: null });
  });

  test('no Tailscale address of its own: nothing is asked, and the words say Tailscale looks disconnected', async () => {
    const asked: string[] = [];
    const reached = await reachConsole(URL_TS, { fetch: down, lookup: unresolved, interfaces: () => ({ en0: [iface('192.168.1.20')] }), via: async (_u: string, a: string) => { asked.push(a); return { ok: true, status: 200 }; } });
    expect(asked).toEqual([]);
    expect(reached.cause).toContain('no Tailscale address of its own');
  });
});

describe('getVia: only the name resolution changes', () => {
  test('the request is for the configured URL (its host names the TLS server and the certificate), verification untouched', async () => {
    let seen: { url: unknown; options: Record<string, any> } | null = null;
    const fake = (url: unknown, options: Record<string, any>, onResponse: (r: any) => void) => {
      seen = { url, options };
      const handlers: Record<string, () => void> = {};
      return { on: (event: string, handler: () => void) => { handlers[event] = handler; }, end: () => onResponse({ statusCode: 303, resume() {}, destroy() {} }), destroy() {} };
    };
    expect(await getVia(URL_TS, OWN, { request: fake as never })).toEqual({ ok: false, status: 303 });
    expect(seen!.url).toBe(URL_TS);
    // Never a weakened check or another server name: those stay the URL's own.
    expect('rejectUnauthorized' in seen!.options).toBe(false);
    expect('servername' in seen!.options).toBe(false);
    expect('checkServerIdentity' in seen!.options).toBe(false);
    expect('ca' in seen!.options).toBe(false);
    expect(seen!.options['agent']).toBe(false);
    // The one change: the configured name resolves to this Mac's own address, in both of Node's lookup shapes.
    const one = await new Promise(done => seen!.options['lookup']('console.example.ts.net', {}, (_e: unknown, address: string, family: number) => done([address, family])));
    const all = await new Promise(done => seen!.options['lookup']('console.example.ts.net', { all: true }, (_e: unknown, list: unknown) => done(list)));
    expect(one).toEqual([OWN, 4]);
    expect(all).toEqual([{ address: OWN, family: 4 }]);
  });

  test('something that isn\'t a TLS server with the host\'s certificate answers nothing', async () => {
    // A plain TCP listener on loopback that closes at once: the real https request's handshake fails, so no answer.
    const server = createServer(socket => socket.destroy());
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    try {
      const port = (server.address() as { port: number }).port;
      expect(await getVia(`https://console.example.ts.net:${port}/t/task`, '127.0.0.1', { timeoutMs: 5_000 })).toBeNull();
    } finally { await new Promise(done => server.close(done)); }
  });
});
