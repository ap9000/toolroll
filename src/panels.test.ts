import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clampRefreshSeconds,
  isSecretPath,
  loadPanelDefinitions,
  MAX_PANEL_BYTES,
  normalizeJsonToPanelCards,
  normalizePanelTone,
  PANEL_TONES,
  parsePanelsToml,
  readAllPanels,
  readBoundedJsonFile,
  readPanelSnapshot,
  removePanelDefinition,
  serializePanelsToml,
  upsertPanelDefinition,
  validateStatusUrl,
  type PanelDefinition,
} from "./panels.js";
import { main } from "./cli.js";
import { bundledBinary } from "./tui-launch.js";
import { openQuietWorld, type QuietWorld } from "../test/quiet-world.js";

describe("declarative panels TOML parser & serializer", () => {
  test("parses valid [[panel]] sections, clamps refreshSeconds, and round-trips", () => {
    const raw = `
# Declarative panels
[[panel]]
id = "ci_status"
title = "CI Pipeline"
kind = "json-file"
source = "~/metrics/ci.json"
refreshSeconds = 2
columns = ["branch", "status", "duration"]
project = "/Users/someone/app"

[[panel]]
id = "local-health"
title = 'Local API'
kind = "status-url"
source = "http://127.0.0.1:4190/health" # inline comment
refresh_seconds = 9999

[[panel]]
id = "snap-1"
title = "Snapshot"
kind = "command-snapshot"
source = "~/metrics/snapshot.json"
`;
    const parsed = parsePanelsToml(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.panels).toEqual([
      {
        id: "ci_status",
        title: "CI Pipeline",
        kind: "json-file",
        source: "~/metrics/ci.json",
        refreshSeconds: 5,
        columns: ["branch", "status", "duration"],
        project: "/Users/someone/app",
      },
      {
        id: "local-health",
        title: "Local API",
        kind: "status-url",
        source: "http://127.0.0.1:4190/health",
        refreshSeconds: 3600,
      },
      {
        id: "snap-1",
        title: "Snapshot",
        kind: "command-snapshot",
        source: "~/metrics/snapshot.json",
        refreshSeconds: 30,
      },
    ]);

    const reparsed = parsePanelsToml(serializePanelsToml(parsed.panels));
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.panels).toEqual(parsed.panels);
  });

  test("rejects shell execution keys, unknown sections, bad slugs, duplicates, and unsafe URLs/paths", () => {
    const bad = `
[exec]
cmd = "whoami"

[[panel]]
id = "bad slug!"
title = "Invalid"
kind = "json-file"
source = "~/ok.json"

[[panel]]
id = "shell-try"
title = "No Shell"
kind = "command-snapshot"
source = "~/snap.json"
command = "echo hacked"

[[panel]]
id = "secret-try"
title = "Env"
kind = "json-file"
source = "~/.env"

[[panel]]
id = "http-remote"
title = "Insecure"
kind = "status-url"
source = "http://example.com/status.json"

[[panel]]
id = "good-one"
title = "Good"
kind = "json-file"
source = "~/good.json"

[[panel]]
id = "good-one"
title = "Duplicate"
kind = "json-file"
source = "~/good2.json"
`;
    const parsed = parsePanelsToml(bad);
    expect(parsed.panels.map(p => p.id)).toEqual(["good-one"]);
    expect(parsed.errors.some(e => e.includes("unsupported section"))).toBe(true);
    expect(parsed.errors.some(e => e.includes("must match [a-z0-9_-]{1,48}"))).toBe(true);
    expect(parsed.errors.some(e => e.includes("never execute commands"))).toBe(true);
    expect(parsed.errors.some(e => e.includes("refused secret"))).toBe(true);
    expect(parsed.errors.some(e => e.includes("restricted to loopback"))).toBe(true);
    expect(parsed.errors.some(e => e.includes("duplicate panel id"))).toBe(true);
  });

  test("validates status-url rules strictly", () => {
    expect(validateStatusUrl("http://127.0.0.1:8080/status.json").ok).toBe(true);
    expect(validateStatusUrl("http://[::1]:8080/status.json").ok).toBe(true);
    expect(validateStatusUrl("https://status.example.org/api.json").ok).toBe(true);
    expect(validateStatusUrl("http://example.org/api.json").ok).toBe(false);
    expect(validateStatusUrl("https://user:pass@example.org/api.json").ok).toBe(false);
    expect(validateStatusUrl("https://169.254.169.254/latest/meta-data").ok).toBe(false);
    expect(validateStatusUrl("file:///etc/passwd").ok).toBe(false);
  });

  test("clamps refreshSeconds properly", () => {
    expect(clampRefreshSeconds(undefined)).toBe(30);
    expect(clampRefreshSeconds(1)).toBe(5);
    expect(clampRefreshSeconds(120)).toBe(120);
    expect(clampRefreshSeconds(99999)).toBe(3600);
  });
});

describe("declarative panels file security, secret scrubbing, and tone normalization", () => {
  let root: string;
  let fakeHome: string;
  let outside: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-panels-")));
    fakeHome = join(root, "home");
    outside = join(root, "outside");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("refuses oversized files (> 64 KiB), secret files, and symlinks escaping home/repo", () => {
    // 1. Oversized file (> 64 KiB)
    const bigFile = join(fakeHome, "big.json");
    writeFileSync(bigFile, JSON.stringify({ data: "x".repeat(MAX_PANEL_BYTES + 100) }), "utf8");
    const bigRes = readBoundedJsonFile(bigFile, { home: fakeHome });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.error).toContain("exceeds maximum size");

    // 2. Secret files (.env, .ssh, .aws)
    const envFile = join(fakeHome, ".env");
    writeFileSync(envFile, '{"KEY":"val"}', "utf8");
    expect(readBoundedJsonFile(envFile, { home: fakeHome }).ok).toBe(false);

    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    const sshFile = join(fakeHome, ".ssh", "config.json");
    writeFileSync(sshFile, '{"host":"prod"}', "utf8");
    expect(readBoundedJsonFile(sshFile, { home: fakeHome }).ok).toBe(false);

    mkdirSync(join(fakeHome, ".aws"), { recursive: true });
    const awsFile = join(fakeHome, ".aws", "credentials.json");
    writeFileSync(awsFile, '{"profile":"default"}', "utf8");
    expect(readBoundedJsonFile(awsFile, { home: fakeHome }).ok).toBe(false);
    expect(isSecretPath("/Users/rosa/.aws/credentials")).toBe(true);
    expect(isSecretPath("/Users/rosa/app/.env.production")).toBe(true);

    // 3. Symlink escaping home/repo
    const outsideSecret = join(outside, "escaped.json");
    writeFileSync(outsideSecret, '{"secret":"outside"}', "utf8");
    const linkInside = join(fakeHome, "escape-link.json");
    symlinkSync(outsideSecret, linkInside);
    const symRes = readBoundedJsonFile(linkInside, { home: fakeHome });
    expect(symRes.ok).toBe(false);
    if (!symRes.ok) expect(symRes.error.toLowerCase()).toContain("symlink");

    // 4. Symlink staying inside home works
    const insideTarget = join(fakeHome, "real.json");
    writeFileSync(insideTarget, '{"status":"ok","builds":4}', "utf8");
    const insideLink = join(fakeHome, "safe-link.json");
    symlinkSync(insideTarget, insideLink);
    const safeRes = readBoundedJsonFile(insideLink, { home: fakeHome });
    expect(safeRes.ok).toBe(true);
  });

  test("command-snapshot never executes shell commands", async () => {
    const marker = join(fakeHome, "should-not-exist");
    const panel: PanelDefinition = {
      id: "no-exec",
      title: "No Exec",
      kind: "command-snapshot",
      source: `$(touch ${marker}); echo '{}'`,
      refreshSeconds: 30,
    };
    const snap = await readPanelSnapshot(panel, { home: fakeHome });
    expect(snap.ok).toBe(false);
    expect(() => readFileSync(marker)).toThrow();
  });

  test("scrubs secrets via scanForSecrets + liveSecretHit and folds every warning colour into neutral", () => {
    expect(PANEL_TONES).toEqual(["neutral", "live", "good", "bad"]);
    expect(normalizePanelTone("ok")).toBe("good");
    expect(normalizePanelTone("healthy")).toBe("good");
    expect(normalizePanelTone("running")).toBe("live");
    expect(normalizePanelTone("failed")).toBe("bad");
    expect(normalizePanelTone("error")).toBe("bad");
    // No warning colour (DESIGN.md, status glyphs): a caution is neutral ink.
    for (const forbidden of ["yellow", "warn", "warning", "orange", "caution"]) {
      expect(normalizePanelTone(forbidden)).toBe("neutral");
    }

    const fakeOpenAiKey = `sk-${"AbCd1234".repeat(5)}`;
    const fakeGithubPat = `ghp_${"xY9z".repeat(9)}`;
    const cards = normalizeJsonToPanelCards(
      {
        title: "Deploy Summary",
        status: "warning",
        branch: "main",
        api_key: "plain-sensitive-key-value",
        note: `leaked ${fakeOpenAiKey}`,
        rawToken: fakeGithubPat,
        dbUrl: "postgres://admin:supersecret@db.internal/prod",
      },
      { id: "deploy", title: "Deploy" },
      "2026-12-02T10:00:00.000Z",
    );

    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.tone).toBe("neutral");
    expect(PANEL_TONES).toContain(card.tone);
    const rowMap = Object.fromEntries(card.rows.map(r => [r.label, r.value]));
    expect(rowMap["branch"]).toBe("main");
    expect(rowMap["api_key"]).toBe("[redacted]");
    expect(rowMap["note"]).toBe("[redacted]");
    expect(rowMap["rawToken"]).toBe("[redacted]");
    expect(rowMap["dbUrl"]).toBe("[redacted]");
    expect(JSON.stringify(cards)).not.toContain(fakeOpenAiKey);
    expect(JSON.stringify(cards)).not.toContain(fakeGithubPat);
    expect(JSON.stringify(cards)).not.toContain("supersecret");
  });

  test("normalizes JSON arrays and respects columns filter", () => {
    const cards = normalizeJsonToPanelCards(
      [
        { name: "api", state: "running", latencyMs: 12, region: "us-east", internal: "skip" },
        { name: "worker", state: "failed", latencyMs: 420, region: "eu-west", internal: "skip" },
      ],
      { id: "services", title: "Services", columns: ["region", "latencyMs"] },
      "2026-12-02T10:00:00.000Z",
    );
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      id: "services-1",
      title: "api",
      tone: "live",
      rows: [
        { label: "region", value: "us-east" },
        { label: "latencyMs", value: "12" },
      ],
    });
    expect(cards[1]).toMatchObject({
      id: "services-2",
      title: "worker",
      tone: "bad",
    });
  });

  test("reads status-url panel with bounded fetch and scrubs response", async () => {
    const fakeFetch: typeof globalThis.fetch = async () =>
      new Response(JSON.stringify({ title: "Queue", ok: true, depth: 7, token: "secret-val" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const panel: PanelDefinition = {
      id: "queue",
      title: "Queue",
      kind: "status-url",
      source: "http://127.0.0.1:9999/status.json",
      refreshSeconds: 15,
    };
    const snap = await readPanelSnapshot(panel, { fetch: fakeFetch, now: new Date("2026-12-02T10:00:00.000Z") });
    expect(snap.ok).toBe(true);
    expect(snap.cards[0]).toMatchObject({
      id: "queue",
      title: "Queue",
      tone: "good",
      rows: [
        { label: "ok", value: "true" },
        { label: "depth", value: "7" },
        { label: "token", value: "[redacted]" },
      ],
    });
  });

  test("upsert and remove panel definitions persist via TOOLROLL_PANELS_FILE", async () => {
    const panelsFile = join(fakeHome, "custom-panels.toml");
    const env = { HOME: fakeHome, TOOLROLL_PANELS_FILE: panelsFile };
    const dataFile = join(fakeHome, "metrics.json");
    writeFileSync(dataFile, JSON.stringify({ title: "Build Metrics", status: "pass", tests: 42 }), "utf8");

    const added = upsertPanelDefinition(
      { id: "metrics", title: "Build Metrics", kind: "json-file", source: dataFile, refreshSeconds: 20 },
      { env, home: fakeHome },
    );
    expect(added.ok).toBe(true);
    expect(loadPanelDefinitions({ env, home: fakeHome }).panels).toHaveLength(1);

    const all = await readAllPanels({ env, home: fakeHome });
    expect(all.panels).toHaveLength(1);
    expect(all.cards[0]).toMatchObject({ id: "metrics", title: "Build Metrics", tone: "good" });

    const removed = removePanelDefinition("metrics", { env, home: fakeHome });
    expect(removed).toMatchObject({ ok: true, removed: true });
    expect(loadPanelDefinitions({ env, home: fakeHome }).panels).toEqual([]);
  });
});

test("saving or removing one panel never erases a section that couldn't be read", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-panels-kept-")));
  try {
    const file = join(dir, "panels.toml");
    const panel: PanelDefinition = { id: "builds", title: "Builds", kind: "json-file", source: join(dir, "builds.json"), refreshSeconds: 60 };
    expect(upsertPanelDefinition(panel, { file })).toMatchObject({ ok: true });
    const written = readFileSync(file, "utf8") + "\n[[panel]]\nid = \"mine\"\ntitel = \"A typo\"\n";
    writeFileSync(file, written);
    expect(upsertPanelDefinition({ ...panel, title: "New" }, { file })).toMatchObject({ ok: false });
    expect(removePanelDefinition("builds", { file })).toMatchObject({ ok: false });
    expect(readFileSync(file, "utf8")).toBe(written);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("toolroll card CLI declarative panels", () => {
  let root: string;
  let prevPanelsFile: string | undefined;
  let prevHome: string | undefined;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-card-cli-")));
    prevPanelsFile = process.env["TOOLROLL_PANELS_FILE"];
    prevHome = process.env["HOME"];
    process.env["HOME"] = root;
    process.env["TOOLROLL_PANELS_FILE"] = join(root, ".toolroll", "panels.toml");
  });

  afterEach(() => {
    if (prevPanelsFile === undefined) delete process.env["TOOLROLL_PANELS_FILE"];
    else process.env["TOOLROLL_PANELS_FILE"] = prevPanelsFile;
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    rmSync(root, { recursive: true, force: true });
  });

  test("registers a JSON file, lists previews via list/--list, and removes via remove/--remove", async () => {
    const metricsFile = join(root, "release-health.json");
    writeFileSync(
      metricsFile,
      JSON.stringify({ status: "healthy", release: "0.9.133", latencyMs: 18, secret: "never-show" }),
      "utf8",
    );

    // 1. Initially empty
    const emptyLines: string[] = [];
    expect(await main(["card", "list", "--json"], l => emptyLines.push(l))).toBe(0);
    expect(JSON.parse(emptyLines.join("\n"))).toMatchObject({ ok: true, command: "card", action: "list", panels: [] });

    // 2. Register JSON panel
    const regLines: string[] = [];
    expect(
      await main(["card", metricsFile, "--id", "rel-health", "--title", "Release Health", "--json"], l => regLines.push(l)),
    ).toBe(0);
    const regPayload = JSON.parse(regLines.join("\n"));
    expect(regPayload).toMatchObject({
      ok: true,
      command: "card",
      action: "registered",
      panel: { id: "rel-health", title: "Release Health", kind: "json-file" },
    });
    expect(regPayload.cards[0]).toMatchObject({ id: "rel-health", title: "Release Health", tone: "good" });
    expect(JSON.stringify(regPayload.cards)).not.toContain("never-show");

    // 3. List via --list
    const listLines: string[] = [];
    expect(await main(["card", "--list", "--json"], l => listLines.push(l))).toBe(0);
    const listPayload = JSON.parse(listLines.join("\n"));
    expect(listPayload.panels).toHaveLength(1);
    expect(listPayload.panels[0].id).toBe("rel-health");
    expect(listPayload.cards).toHaveLength(1);

    // 4. Refuse registering a secret file (.env)
    const envFile = join(root, ".env");
    writeFileSync(envFile, '{"FOO":"bar"}', "utf8");
    const badLines: string[] = [];
    expect(await main(["card", envFile, "--json"], l => badLines.push(l))).toBe(3);
    expect(JSON.parse(badLines.join("\n")).ok).toBe(false);

    // 5. Remove via `toolroll card remove <id>`
    const rmLines: string[] = [];
    expect(await main(["card", "remove", "rel-health", "--json"], l => rmLines.push(l))).toBe(0);
    expect(JSON.parse(rmLines.join("\n"))).toMatchObject({ ok: true, command: "card", action: "remove", id: "rel-health", removed: true });

    // 6. Removing again returns not-found (exit 3)
    const rmAgain: string[] = [];
    expect(await main(["card", "--remove", "rel-health", "--json"], l => rmAgain.push(l))).toBe(3);
    expect(JSON.parse(rmAgain.join("\n"))).toMatchObject({ ok: false, command: "card", reason: "not-found" });
  });
});

describe("HTTP /api/panels and /engine/panels endpoints", () => {
  let world: QuietWorld;
  let root: string;
  let prevPanelsFile: string | undefined;
  let prevHome: string | undefined;

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-panels-http-")));
    prevPanelsFile = process.env["TOOLROLL_PANELS_FILE"];
    prevHome = process.env["HOME"];
    process.env["HOME"] = root;
    process.env["TOOLROLL_PANELS_FILE"] = join(root, ".toolroll", "panels.toml");
    world = await openQuietWorld(() => {});
  });

  afterEach(async () => {
    await world.close();
    if (prevPanelsFile === undefined) delete process.env["TOOLROLL_PANELS_FILE"];
    else process.env["TOOLROLL_PANELS_FILE"] = prevPanelsFile;
    if (prevHome === undefined) delete process.env["HOME"];
    else process.env["HOME"] = prevHome;
    rmSync(root, { recursive: true, force: true });
  });

  test("serves read-only normalized panels at GET /engine/panels and GET /api/panels", async () => {
    const statusJson = join(root, "ci.json");
    writeFileSync(statusJson, JSON.stringify({ title: "Build Gate", status: "running", passed: 19, failed: 0 }), "utf8");
    upsertPanelDefinition(
      { id: "build-gate", title: "Build Gate", kind: "json-file", source: statusJson, refreshSeconds: 30 },
      { env: process.env, home: root },
    );

    const { cookie } = await world.signIn();

    for (const path of ["/engine/panels", "/api/panels"]) {
      const res = await world.send(path, "GET", { cookie });
      expect(res.status, path).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.panels).toHaveLength(1);
      expect(body.panels[0]).toMatchObject({ id: "build-gate", title: "Build Gate", kind: "json-file", ok: true });
      expect(body.cards[0]).toMatchObject({ id: "build-gate", title: "Build Gate", tone: "live" });
    }

    // Unauthenticated callers are redirected/refused (console stage, never public).
    const anon = await world.send("/engine/panels", "GET");
    expect(anon.status).not.toBe(200);
  });
});

describe("prebuilt Rust TUI release packaging verification (scripts/build-tui-release.mjs)", () => {
  test("dry-run --check validates layout matching tui-launch.ts bundledBinary and contract digest", async () => {
    const mod = await import("../scripts/build-tui-release.mjs");
    const hostKey = mod.hostPlatformKey();
    const repoRoot = realpathSync(join(import.meta.dirname, ".."));
    expect(mod.stagedBinaryPath(repoRoot, hostKey)).toBe(bundledBinary(repoRoot, hostKey));

    const check = await mod.checkReleasePackaging({ packageRoot: repoRoot });
    expect(check.problems).toEqual([]);
    expect(check.ok).toBe(true);
    expect(check.contract).toMatch(/^[0-9a-f]{64}$/);
  });

  test("--check detects missing staged binary when requireStaged=true and catches contract mismatches", async () => {
    const mod = await import("../scripts/build-tui-release.mjs");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-tui-pkg-check-")));
    try {
      mkdirSync(join(dir, "tui", "crates", "toolroll-api", "src"), { recursive: true });
      mkdirSync(join(dir, "dist", "contracts"), { recursive: true });
      writeFileSync(join(dir, "tui", "Cargo.toml"), "[workspace]\n", "utf8");
      writeFileSync(join(dir, "tui", "crates", "toolroll-api", "src", "contract-digest.txt"), `${"a".repeat(64)}\n`, "utf8");
      writeFileSync(join(dir, "dist", "contracts", "engine-api.js"), `export const engineContractDigest = () => "${"b".repeat(64)}";\n`, "utf8");
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "toolroll", files: ["dist"], scripts: { "build:tui": "node scripts/build-tui-release.mjs" } }),
        "utf8",
      );

      const mismatch = await mod.checkReleasePackaging({ packageRoot: dir, requireStaged: true });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.problems.some((p: string) => p.includes("Contract digest mismatch"))).toBe(true);
      expect(mismatch.problems.some((p: string) => p.includes("Missing staged binary"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
