/** Shared fixture harness for the `toolroll up` integration suites (`src/up*.slow.test.ts`). */
import { expect } from "vitest";
import type { SignInOpener } from "../src/sign-in-page.js";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runOperate } from "../src/operate.js";
import { freePort } from "./free-port.js";

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };

export function upGit(args: string[], cwd: string): Buffer {
  return execFileSync("git", args, {
    cwd,
    env: { ...gitEnv, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

export interface UpFixture {
  port: number;
  base: string;
  repo: string;
  db: string;
  lines: string[];
  up: (extra?: string[], port?: number, onOutput?: (line: string) => void) => Promise<number>;
  envelope: () => Record<string, unknown>;
  cleanup: () => void;
}

export async function createUpFixture(forMs = 1200): Promise<UpFixture> {
  const port = await freePort();
  const base = mkdtempSync(join(tmpdir(), "so-up-"));
  const repo = join(base, "project");
  const db = join(base, "orders.db");
  execFileSync("mkdir", ["-p", repo]);
  upGit(["init", "-q"], repo);
  writeFileSync(join(repo, "README.md"), "hello\n");
  upGit(["add", "."], repo);
  upGit(["commit", "-qm", "first"], repo);
  const fixture: UpFixture = {
    port,
    base,
    repo,
    db,
    lines: [],
    up: (extra = [], targetPort = fixture.port, onOutput) =>
      runOperate("up", ["--repo", fixture.repo, "--port", String(targetPort), "--for", String(forMs), "--json", ...extra], line => {
        fixture.lines.push(line);
        onOutput?.(line);
      }, { databaseFile: fixture.db }),
    envelope: () => JSON.parse(fixture.lines.join("\n")) as Record<string, unknown>,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
  return fixture;
}

/**
 * The opener `up` hands its sign-in page to (eight k1), standing in for the platform's own: what it was started with is
 * kept, checked to carry nothing but the page's path, and the link that page carries is read from it, as a browser would.
 */
export function signInOpener(opened: string[], onLink: (link: string) => void = () => {}): SignInOpener {
  return (command, args) => {
    expect(command).toBe(process.platform === "darwin" ? "open" : "xdg-open");
    expect(args).toHaveLength(1);
    expect(args[0]).toMatch(/\/\.toolroll-run\/sign-in-[A-Za-z0-9]{6}\/open\.html$/);
    expect(args.join(" ")).not.toMatch(/login|once|[A-Za-z0-9_-]{43}/);
    expect(statSync(args[0]!).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(args[0]!)).mode & 0o777).toBe(0o700);
    const link = /location\.replace\("([^"]+)"\)/.exec(readFileSync(args[0]!, "utf8"))![1]!;
    opened.push(link);
    onLink(link);
    // A real program that exits at once, successfully: the opener's channel waits on its exit.
    return spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  };
}
