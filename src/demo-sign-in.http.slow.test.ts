import { describe, expect, test } from "vitest";
import { demoLoopbackOrigin, demoSignInLink, type DemoCaller } from "./demo-sign-in.js";
import { demo, PERSON, visit } from "../test/demo-server.js";

describe("where a demo sign-in link may point", () => {
  test("only the bound loopback address: 127.0.0.1 or ::1, never a wildcard, a LAN address or a name", () => {
    expect(demoLoopbackOrigin({ address: "127.0.0.1", family: "IPv4", port: 4351 })).toBe("http://127.0.0.1:4351");
    expect(demoLoopbackOrigin({ address: "::1", family: "IPv6", port: 4351 })).toBe("http://[::1]:4351");
    for (const address of ["0.0.0.0", "::", "192.168.1.20", "100.64.0.7", "::ffff:127.0.0.1", "localhost", "demo.example"]) {
      expect(demoLoopbackOrigin({ address, family: "IPv4", port: 4351 }), address).toBeNull();
    }
    expect(demoLoopbackOrigin("/tmp/socket")).toBeNull();
    expect(demoLoopbackOrigin(null)).toBeNull();
    expect(demoLoopbackOrigin({ address: "127.0.0.1", family: "IPv4", port: 0 })).toBeNull();
  });

  test.each([
    ["stdin not a terminal (piped)", { stdin: false }],
    ["stdout not a terminal", { stdout: false }],
    ["under a coding agent", { agent: true }],
    ["--json", { json: true }],
  ] as [string, Partial<DemoCaller>][])("%s: nothing is minted", (_label, change) => {
    let minted = 0;
    const server = { mintSignInLink: () => { minted += 1; return "/login/once/x"; }, address: () => ({ address: "127.0.0.1", family: "IPv4", port: 4351 }) };
    expect(demoSignInLink(server, "demo", { ...PERSON, ...change })).toBeNull();
    expect(minted).toBe(0);
  });

  test("a wildcard bind: nothing is minted", () => {
    let minted = 0;
    const server = { mintSignInLink: () => { minted += 1; return "/login/once/x"; }, address: () => ({ address: "0.0.0.0", family: "IPv4", port: 4351 }) };
    expect(demoSignInLink(server, "demo", PERSON)).toBeNull();
    expect(minted).toBe(0);
  });
});

describe("the demo's link, against real servers", () => {
  test("signs this computer's browser in once, as the demo account; a replay is refused; the code never reaches the ledger", async () => {
    const one = await demo("127.0.0.1");
    const link = demoSignInLink(one.server, one.seed.login.name, PERSON)!;
    expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${one.port}/login/once/[A-Za-z0-9_-]{43}$`));
    const first = await visit(link);
    expect(first.headers.get("set-cookie") ?? "").toMatch(/HttpOnly/);
    expect([303, 200]).toContain(first.status);
    const replay = await visit(link);
    expect(replay.status).toBe(410);
    expect(replay.headers.get("set-cookie")).toBeNull();
    const code = link.slice(link.lastIndexOf("/") + 1);
    const ledger = one.store.handle.prepare("SELECT action, outcome, detail FROM action_ledger WHERE source = 'sign-in'").all().map(row => ({ ...row }));
    expect(ledger).toContainEqual({ action: "signed in", outcome: "one-time link", detail: null });
    expect(JSON.stringify(one.store.handle.prepare("SELECT * FROM action_ledger").all())).not.toContain(code);
  });

  test("a code minted by one demo is refused by another server", async () => {
    const one = await demo("127.0.0.1");
    const other = await demo("127.0.0.1");
    const link = demoSignInLink(one.server, one.seed.login.name, PERSON)!;
    const elsewhere = await visit(link.replace(`:${one.port}/`, `:${other.port}/`));
    expect(elsewhere.status).toBe(410);
    expect(elsewhere.headers.get("set-cookie")).toBeNull();
    // Still unspent where it was minted: the other server's refusal took nothing from it.
    expect((await visit(link)).headers.get("set-cookie") ?? "").toMatch(/HttpOnly/);
  });

  test("with --allow-host, the link is still on the loopback origin it was bound to, never the allowed name", async () => {
    const one = await demo("127.0.0.1", ["demo.example:8443"]);
    const link = demoSignInLink(one.server, one.seed.login.name, PERSON)!;
    expect(link.startsWith(`http://127.0.0.1:${one.port}/login/once/`)).toBe(true);
    expect(link).not.toContain("demo.example");
    expect((await visit(link)).headers.get("set-cookie") ?? "").toMatch(/HttpOnly/);
  });

  test("a wildcard bind (0.0.0.0): no link is minted", async () => {
    const one = await demo("0.0.0.0");
    let minted = 0;
    const counting = { mintSignInLink: (account: string) => { minted += 1; return one.server.mintSignInLink(account); }, address: () => one.server.address() };
    expect(demoSignInLink(counting, one.seed.login.name, PERSON)).toBeNull();
    expect(minted).toBe(0);
  });
});
