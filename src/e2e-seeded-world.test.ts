import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { copySeededWorld, createSeededWorld, resolveWorldAgent } from "../scripts/e2e-kit.mjs";
import { assertIsolated, isolatedEnvironment } from "../scripts/isolated-env.mjs";
import { scriptedProvider } from "../scripts/fixtures/scripted-provider.mjs";

const dirs: string[] = [];
const makeDir = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Minimal CLI fixture matching the commands createSeededWorld issues against --db. */
function makeStubCli(dir: string): string {
  const bin = join(dir, "stub-bin.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const argv = process.argv.slice(2);
const opt = name => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
const dbPath = opt("--db");
const db = new DatabaseSync(dbPath);
db.exec(\`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 15000;
  CREATE TABLE IF NOT EXISTS approver (name TEXT PRIMARY KEY, token TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS phase_config (phase TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS runner (name TEXT PRIMARY KEY, repos TEXT NOT NULL, token TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS verify_command (id INTEGER PRIMARY KEY AUTOINCREMENT, repo TEXT NOT NULL, command TEXT NOT NULL, timeout_ms INTEGER NOT NULL, digest TEXT NOT NULL, recovery_setup_digest TEXT);
\`);

if (argv[0] === "approver" && argv[1] === "add") {
  db.prepare("INSERT OR REPLACE INTO approver (name, token) VALUES (?, ?)").run(argv[2], opt("--password"));
  console.log(JSON.stringify({ ok: true, name: argv[2] }));
} else if (argv[0] === "config" && argv[1] === "set") {
  db.prepare("INSERT OR REPLACE INTO phase_config (phase, provider, model) VALUES (?, ?, ?)").run(argv[2], opt("--provider"), opt("--model"));
  console.log(JSON.stringify({ ok: true, phase: argv[2] }));
} else if (argv[0] === "config" && argv[1] === "unconfined-agents") {
  console.log(JSON.stringify({ ok: true }));
} else if (argv[0] === "runner" && argv[1] === "register") {
  const repo = opt("--repo");
  const token = "tok-worker-seeded";
  db.prepare("INSERT OR REPLACE INTO runner (name, repos, token) VALUES (?, ?, ?)").run(argv[2], JSON.stringify([repo]), token);
  console.log(JSON.stringify({ name: argv[2], token }));
} else if (argv[0] === "verify" && argv[1] === "set") {
  const repo = opt("--repo");
  const command = opt("--command");
  const timeoutMs = Number(opt("--timeout-seconds")) * 1000;
  const digest = createHash("sha256").update(\`\${repo}\\0\${command}\\0\${timeoutMs}\`, "utf8").digest("hex").slice(0, 16);
  db.prepare("INSERT INTO verify_command (repo, command, timeout_ms, digest, recovery_setup_digest) VALUES (?, ?, ?, ?, NULL)").run(repo, command, timeoutMs, digest);
  console.log(JSON.stringify({ ok: true, repo, digest }));
} else {
  process.stderr.write("unexpected args: " + argv.join(" "));
  process.exit(1);
}
db.close();
`);
  chmodSync(bin, 0o755);
  return bin;
}

describe("seeded template world (RM-SEEDED-WORLD)", () => {
  it("resolves scripted agent without inspecting owner config and rejects unknown real providers", async () => {
    await expect(resolveWorldAgent({ journeys: "scripted" })).resolves.toEqual({ agentProvider: "claude", agentModel: "sonnet" });
    await expect(resolveWorldAgent({ journeys: "real", realProvider: "claude", realModel: "opus" })).resolves.toEqual({ agentProvider: "claude", agentModel: "opus" });
    await expect(resolveWorldAgent({ journeys: "real", realProvider: "invalid" })).rejects.toThrow("--real-provider takes codex or claude");
  });

  it("seeds once, copies cleanly into isolated group worlds with rewritten DB paths and digests, and cleans up", async () => {
    const fixtureDir = makeDir("so-seeded-fixture-");
    const bin = makeStubCli(fixtureDir);
    const homeBefore = process.env.HOME;

    const template = await createSeededWorld({ agentProvider: "claude", agentModel: "sonnet", bin });
    try {
      // Creating a template must not mutate the caller's process.env.
      expect(process.env.HOME).toBe(homeBefore);
      expect(existsSync(template.db)).toBe(true);
      expect(existsSync(`${template.db}-wal`)).toBe(false);
      expect(existsSync(`${template.db}-shm`)).toBe(false);
      expect(existsSync(template.manifestPath)).toBe(true);

      const copyOne = (label: string, seed?: (repo: string) => void) => {
        const root = makeDir(`so-copy-${label}-`);
        const repo = join(root, "shop");
        const state = join(root, "state");
        const db = join(state, "orders.db");
        mkdirSync(repo);
        mkdirSync(state);
        const provider = scriptedProvider(join(root, "provider"));
        const isolation = isolatedEnvironment({
          root,
          first: [provider.bin],
          set: { XDG_CONFIG_HOME: join(root, "config") },
        });
        assertIsolated(isolation.env, { root });
        const copied = copySeededWorld(template.root, {
          root,
          repo,
          state,
          db,
          seed,
          agentProvider: "claude",
          agentModel: "sonnet",
          env: isolation.env,
        });
        expect(copied).not.toBeNull();
        return { root, repo, state, db, isolation, provider, copied: copied! };
      };

      const a = copyOne("a", repo => { writeFileSync(join(repo, "EXTRA.md"), "group a\n"); });
      const b = copyOne("b");

      // Separate directories, separate HOME, separate provider bin, separate DBs.
      expect(a.root).not.toBe(b.root);
      expect(a.isolation.home).not.toBe(b.isolation.home);
      expect(a.provider.bin).not.toBe(b.provider.bin);
      expect(a.copied.passwords).toEqual(b.copied.passwords);

      // Seed callback only amended group A's repo (not B or template), keeping a single seed commit.
      expect(existsSync(join(a.repo, "EXTRA.md"))).toBe(true);
      expect(existsSync(join(b.repo, "EXTRA.md"))).toBe(false);
      expect(existsSync(join(template.repo, "EXTRA.md"))).toBe(false);
      const commitCountA = execFileSync("git", ["-C", a.repo, "rev-list", "--count", "HEAD"], { encoding: "utf8", env: a.isolation.env }).trim();
      expect(commitCountA).toBe("1");

      // Verify SQLite paths were rewritten to each copy's repo and digests match src/store.ts formula.
      for (const worldCopy of [a, b]) {
        const db = new DatabaseSync(worldCopy.db);
        try {
          const runner = db.prepare("SELECT repos FROM runner WHERE name = 'worker'").get() as { repos: string };
          expect(JSON.parse(runner.repos)).toEqual([worldCopy.repo]);
          expect(runner.repos).not.toContain(template.root);

          const verify = db.prepare("SELECT repo, command, timeout_ms, digest FROM verify_command").get() as { repo: string; command: string; timeout_ms: number; digest: string };
          expect(verify.repo).toBe(worldCopy.repo);
          expect(verify.repo).not.toContain(template.root);
          const expectedDigest = createHash("sha256")
            .update(`${worldCopy.repo}\0${verify.command}\0${verify.timeout_ms}`, "utf8")
            .digest("hex")
            .slice(0, 16);
          expect(verify.digest).toBe(expectedDigest);
        } finally {
          db.close();
        }
      }

      // Mutating copy A's DB and repo does not affect copy B or the template.
      const dbA = new DatabaseSync(a.db);
      dbA.prepare("UPDATE phase_config SET model = 'haiku' WHERE phase = 'build'").run();
      dbA.close();
      writeFileSync(join(a.repo, "src", "math.js"), "export const add = () => 0;\n");

      const dbB = new DatabaseSync(b.db);
      const modelB = (dbB.prepare("SELECT model FROM phase_config WHERE phase = 'build'").get() as { model: string }).model;
      dbB.close();
      expect(modelB).toBe("sonnet");
      expect(readFileSync(join(b.repo, "src", "math.js"), "utf8")).toContain("a + b");

      // Incompatible agent config or missing dir returns null cleanly.
      const mismatchRoot = makeDir("so-copy-mismatch-");
      mkdirSync(join(mismatchRoot, "shop"));
      mkdirSync(join(mismatchRoot, "state"));
      expect(copySeededWorld(template.root, {
        root: mismatchRoot,
        repo: join(mismatchRoot, "shop"),
        state: join(mismatchRoot, "state"),
        db: join(mismatchRoot, "state", "orders.db"),
        agentProvider: "codex",
        agentModel: "gpt-5.4",
        env: process.env,
      })).toBeNull();
      expect(copySeededWorld(join(fixtureDir, "does-not-exist"), {
        root: mismatchRoot,
        repo: join(mismatchRoot, "shop"),
        state: join(mismatchRoot, "state"),
        db: join(mismatchRoot, "state", "orders.db"),
        agentProvider: "claude",
        agentModel: "sonnet",
        env: process.env,
      })).toBeNull();

      // Cleanup removes the template root while keeping copies intact.
      template.cleanup();
      expect(existsSync(template.root)).toBe(false);
      expect(existsSync(a.db)).toBe(true);
      expect(existsSync(b.db)).toBe(true);
    } finally {
      template.cleanup();
    }
  });
});
