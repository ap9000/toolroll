import { srtTermsOf } from "../../src/agent-fence.js";
import { seatbeltRulesFor } from "../../src/sandbox-runtime.js";
import { expect, test, vi } from "vitest";
import { servePausedRequest } from "../../src/canvas-browser.js";
import { ownsConnection } from "../../src/canvas-server.js";

const origin = "http://127.0.0.1:5173";
const blocked = [
  "http://127.0.0.1:4180/", "http://127.0.0.1:6108/", "http://[::1]:5173/", "http://localhost:5173/",
  "http://169.254.169.254/latest/", "http://192.168.1.1/", "http://127.0.0.1:5173@10.0.0.1/",
  "http://rebind.example:5173/", "https://127.0.0.1:5173/", "file:///tmp/private", "ws://127.0.0.1:5173/",
];

test.each(blocked)("no request or DNS lookup for %s, even as a subresource or a redirect hop", async url => {
  const request = vi.fn();
  for (const resourceType of ["Image", "Script", "Document", "XHR"]) {
    const result = await servePausedRequest(origin, { url, method: "GET" }, request);
    expect(result.method, resourceType).toBe("Fetch.failRequest");
  }
  expect(request).not.toHaveBeenCalled();
});

test.each([...blocked, "//localhost:5173/", "/\\10.1.2.3/"])("a redirect to %s never reaches the browser", async location => {
  const request = vi.fn(async () => ({ status: 302, headers: { location }, body: Buffer.alloc(0) }));
  const result = await servePausedRequest(origin, { url: origin + "/", method: "GET" }, request);
  expect(result.method).toBe("Fetch.failRequest");
  expect(request).toHaveBeenCalledTimes(1);
});

test("the browser receives bytes for a local script without making a direct network request", async () => {
  const request = vi.fn(async () => ({ status: 200, headers: { "content-type": "text/javascript", "alt-svc": "elsewhere" }, body: Buffer.from("app") }));
  const result = await servePausedRequest(origin, { url: origin + "/app.js?t=1", method: "GET" }, request);
  expect(request).toHaveBeenCalledWith("/app.js?t=1");
  expect(result).toMatchObject({ method: "Fetch.fulfillRequest", params: { body: "YXBw" } });
  expect(JSON.stringify(result)).not.toContain("elsewhere");
});

test("an existing or replacement service on the approved port cannot receive the HTTP request", () => {
  const socket = "p123\ng123\nf6\nn127.0.0.1:5173->127.0.0.1:52888\n";
  expect(ownsConnection(socket, 123, 5173, 52888)).toBe(true);
  expect(ownsConnection(socket, 124, 5173, 52888)).toBe(false);
  expect(ownsConnection(socket, 123, 5173, 52889)).toBe(false);
  expect(ownsConnection(socket.replace("g123", "g999"), 123, 5173, 52888)).toBe(false);
});

test("the server gets a single loopback listener and no outgoing sockets", () => {
  const terms = srtTermsOf([], {
    readOnly: [], readable: [], lookup: [],
    network: { mode: "allowlist", loopback: "proxy-only", proxyPort: 0, brokerPorts: [], socketRoots: [], listenPort: 5173 },
  });
  expect(terms.network).toMatchObject({ kind: "proxy", localServices: false, httpPort: 0 });
  const rules = seatbeltRulesFor(terms);
  expect(rules).toContain('(allow network-bind (local ip "localhost:5173"))');
  expect(rules).toContain('(allow network-inbound (local ip "localhost:5173"))');
  expect(rules).not.toMatch(/allow network-outbound/);
  expect(() => seatbeltRulesFor({ ...terms, network: { ...terms.network, kind: "proxy", httpPort: 0, localServices: false, unixSockets: [], listenPort: -1 } })).toThrow();
});

test("a hostname with changing DNS answers is rejected before either lookup", async () => {
  const { default: dns } = await import("node:dns");
  const addresses = ["127.0.0.1", "10.0.0.7"];
  const lookup = vi.spyOn(dns, "lookup").mockImplementation(((_name: string, callback: (error: null, ip: string, family: number) => void) => {
    callback(null, addresses.shift()!, 4);
  }) as typeof dns.lookup);
  const request = vi.fn();
  try {
    for (let i = 0; i < 2; i++) {
      const response = await servePausedRequest(origin, { url: "http://changing.example:5173/app.js", method: "GET" }, request);
      expect(response.method).toBe("Fetch.failRequest");
    }
    expect(request).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  } finally { lookup.mockRestore(); }
});
