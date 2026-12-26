/**
 * Eight W2: `toolroll demo` opens signed in through a one-time link — security rules. Only a person at the demo's own
 * terminal gets one; only for the sandbox's fixed demo account; only on a loopback origin built from the address the
 * server actually bound (never --allow-host or any input); single use; useless against any other server; the code
 * never reaches the ledger. Real demo sandboxes and real servers on ephemeral loopback ports; no browser opens.
 */
import { describe, expect, test } from "vitest";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { main } from "./cli.js";
import { demoSignInLink } from "./demo-sign-in.js";
import { spawn } from "node:child_process";
import { ledgerSpent, removeSignInPageWhenSpent, writeSignInPage } from "./sign-in-page.js";
import { demo, PERSON, visit } from "../test/demo-server.js";

describe("the demo's link, against real servers", () => {
  test("IPv6 loopback: the link is on [::1], and works there", async () => {
    let one: Awaited<ReturnType<typeof demo>>;
    try { one = await demo("::1"); } catch (error) {
      // Only a machine with no IPv6 loopback skips this; any other failure is a failure.
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      throw error;
    }
    const link = demoSignInLink(one.server, one.seed.login.name, PERSON)!;
    expect(link.startsWith(`http://[::1]:${one.port}/login/once/`)).toBe(true);
    expect((await visit(link)).headers.get("set-cookie") ?? "").toMatch(/HttpOnly/);
  });
});

describe("toolroll demo", () => {
  /** `toolroll demo` until its greeting is out, then stopped (its stop seam), with what it opened. */
  /** `toolroll demo` until its greeting is out (or, with `whileUp`, until that is done too), then stopped (its stop
   * seam), with the page paths it handed the opener. */
  async function runDemo(argv: string[], caller: { terminal: boolean; underAgent: boolean }, whileUp: (opened: string[]) => Promise<void> = async () => {}, openerExits = 0): Promise<{ out: string[]; opened: string[] }> {
    const out: string[] = [], opened: string[] = [];
    let stop: () => void = () => {};
    const stopped = new Promise<void>(resolve => { stop = resolve; });
    const code = await main(["demo", "--port", "0", ...argv], line => { out.push(line); if (/Ctrl-C|"command":\s*"demo"/.test(line)) void whileUp(opened).finally(stop); }, {
      // The platform opener's channel itself (sign-in-page.ts): what it would be started with, never a real browser.
      demo: { ...caller, opener: (command, args) => { expect(command).toBe(process.platform === "darwin" ? "open" : "xdg-open"); opened.push(...args); return spawn(process.execPath, ["-e", `process.exit(${openerExits})`], { stdio: "ignore" }); }, stop: stopped },
    });
    expect(code).toBe(0);
    return { out, opened };
  }

  test("a person at its terminal: the opener gets only a 0600 page's path, never the link; the page signs in and goes once spent", async () => {
    const seen: { mode: number; dirMode: number; link: string; signedIn: string; goneAfter: boolean }[] = [];
    const { out, opened } = await runDemo([], { terminal: true, underAgent: false }, async files => {
      // The greeting comes first; the page is handed over right after it.
      for (const deadline = Date.now() + 5_000; files.length === 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
      const file = files[0]!;
      const link = /location\.replace\("([^"]+)"\)/.exec(readFileSync(file, "utf8"))![1]!;
      const mode = statSync(file).mode & 0o777, dirMode = statSync(dirname(file)).mode & 0o777;
      const signedIn = (await fetch(link, { redirect: "manual" })).headers.get("set-cookie") ?? "";
      for (const deadline = Date.now() + 5_000; existsSync(file) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 100));
      seen.push({ mode, dirMode, link, signedIn, goneAfter: !existsSync(file) });
    });
    expect(opened).toHaveLength(1);
    // What the opener was handed: a path, with no code in it.
    expect(opened[0]).toMatch(/\/sign-in-[^/]+\/open\.html$/);
    expect(opened[0]).not.toMatch(/login|once|[A-Za-z0-9_-]{43}/);
    expect(seen[0]).toMatchObject({ mode: 0o600, dirMode: 0o700, goneAfter: true });
    expect(seen[0]!.link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/login\/once\/[A-Za-z0-9_-]{43}$/);
    expect(seen[0]!.signedIn).toMatch(/HttpOnly/);
    expect(out.join("\n")).not.toContain("/login/once/");
    expect(out).toContain("For your own project, run `toolroll` in its folder.");
  });

  test("an opener that fails: the greeting never says it opened, and says how to sign in instead; no page is left", async () => {
    const { out, opened } = await runDemo([], { terminal: true, underAgent: false }, async () => {}, 1);
    expect(opened).toHaveLength(1);
    expect(existsSync(opened[0]!)).toBe(false);
    expect(out).not.toContain("Opened in your browser, signed in.");
    expect(out).toContain("Your browser didn't open: go to the address above and sign in with the login above.");
    expect(out.join("\n")).not.toContain("/login/once/");
  });

  test("an unspent page is deleted when the demo stops", async () => {
    const { opened } = await runDemo([], { terminal: true, underAgent: false });
    expect(opened).toHaveLength(1);
    expect(existsSync(opened[0]!)).toBe(false);
  });

  test("under a coding agent, without a terminal, or with --json: no link is minted, printed or opened", async () => {
    for (const [argv, caller] of [[[], { terminal: true, underAgent: true }], [[], { terminal: false, underAgent: false }], [["--json"], { terminal: true, underAgent: false }]] as [string[], { terminal: boolean; underAgent: boolean }][]) {
      const { out, opened } = await runDemo(argv, caller);
      expect(opened, JSON.stringify(caller)).toEqual([]);
      expect(out.join("\n")).not.toContain("/login/once/");
    }
  });

  test("bound beyond loopback (--host 0.0.0.0): no link; today's greeting", async () => {
    const { out, opened } = await runDemo(["--host", "0.0.0.0"], { terminal: true, underAgent: false });
    expect(opened).toEqual([]);
    expect(out.join("\n")).not.toContain("/login/once/");
  });
});

describe("how the link reaches the browser", () => {
  // The opener itself (path-only arguments, no override, real failures) is proved in sign-in-page.test.ts.
  test("the page: 0600 in a fresh 0700 folder; an unspent one goes when the link expires", async () => {
    const one = await demo("127.0.0.1");
    const link = demoSignInLink(one.server, one.seed.login.name, PERSON)!;
    const file = writeSignInPage(one.sandbox, link);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
    expect(readFileSync(file, "utf8")).toContain(`location.replace(${JSON.stringify(link)})`);
    removeSignInPageWhenSpent(file, ledgerSpent(one.store, "one-time link", one.seed.login.name), { everyMs: 20, expiresAt: Date.now() + 150 });
    expect(existsSync(file)).toBe(true);
    for (const deadline = Date.now() + 3_000; existsSync(file) && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 20));
    expect(existsSync(file)).toBe(false);
  });
});
