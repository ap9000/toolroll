/** Shared fixture harness for the `toolroll up` integration suites (`src/up*.slow.test.ts`). */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
