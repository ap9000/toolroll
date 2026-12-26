import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runOperate } from "./operate.js";
import { freePorts } from "../test/free-port.js";
import { createUpFixture, signInOpener, type UpFixture } from "../test/up-harness.js";

describe("toolroll up — handoff and capacity", () => {
  let fx: UpFixture;

  beforeEach(async () => {
    fx = await createUpFixture(100);
  });
  afterEach(() => {
    fx?.cleanup();
  });

  // The shared opener checks the actual command (open on macOS), page permissions and link.
  test("at a terminal it opens a one-time sign-in and says where the password is; --no-open opens nothing", async () => {
    const [p15, p18] = await freePorts(2);
    const opened: string[] = [];
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p15), "--for", "100"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener(opened) },
    })).toBe(0);
    // Three lines (onboarding): where it is, that it opens signed in, and what to do if it doesn't. The browser gets a
    // one-time sign-in link that is never printed; neither is the password.
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${p15}/login/once/[A-Za-z0-9_-]{43}$`));
    const greeting = fx.lines.join("\n");
    const [, secret = ""] = readFileSync(join(fx.base, ".toolroll-secrets", "up-login.txt"), "utf8").trim().split(" ");
    expect(greeting).not.toContain(secret);
    expect(greeting).not.toContain("/login/once/");
    // Every start says where the password is saved and the exact command that shows it, whether or not the browser
    // opened, and never the password itself.
    const showsPassword = (said: string, file = join(fx.base, ".toolroll-secrets", "up-login.txt")): void => {
      expect(said).toContain(`Your password: run \`cat -- '${file}'\``);
    };
    showsPassword(greeting);
    // A person at a terminal reads at most one plain sentence about containment; --verbose adds the exact status.
    expect(fx.lines.join("\n")).not.toContain("watch: containment: ");
    expect(fx.lines.filter(line => line.startsWith("Agents run without Linux process containment")).length).toBeLessThanOrEqual(1);
    // onboard names the console where up last served it.
    expect(JSON.parse(readFileSync(join(fx.base, "up-console.json"), "utf8"))).toMatchObject({ url: `http://127.0.0.1:${p15}/` });
    fx.lines = [];
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p18), "--for", "100", "--no-open"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener(opened) },
    })).toBe(0);
    expect(opened).toHaveLength(1);
    showsPassword(fx.lines.join("\n"));
    expect(fx.lines.join("\n")).not.toContain(secret);
    // l1: the containment sentence is said once per installation, not on every start (where it applies: Linux).
    expect(fx.lines.filter(line => line.startsWith("Agents run without Linux process containment"))).toEqual([]);
  });

  test("at a terminal --verbose adds the exact containment status", async () => {
    const [p17] = await freePorts(1);
    expect(await runOperate("up", ["--repo", fx.repo, "--port", String(p17), "--for", "100", "--verbose"], line => fx.lines.push(line), {
      databaseFile: fx.db,
      upSeams: { terminal: true, env: {}, signInOpener: signInOpener([]) },
    })).toBe(0);
    expect(fx.lines.join("\n")).toContain("watch: containment: ");
  });
});
