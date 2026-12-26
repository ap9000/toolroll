import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import { engineReportMismatches, expectedContract } from "../scripts/engine-build.mjs";
import {
  binaryInputsChanged,
  binaryJobProblem,
  classifyMainRun,
  inputFingerprint,
  unchangedFingerprint,
  isTrustedArtifactRedirect,
  materializeAndVerify,
  mergedPrRunProblem,
  readZipEntries,
  tryReuseKind,
  verifyArtifactArchive,
  workflowIs,
} from "../scripts/package-reuse.mjs";
import { reportMismatches } from "../scripts/tui-build.mjs";

const REPO = "ap9000/toolroll";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_P = "d".repeat(40);
const TREE_1 = "1".repeat(40);
const TREE_2 = "2".repeat(40);

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pkg-reuse-unit-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Minimal valid 64-bit static ELF x86-64 binary header (passes tui-build.mjs headerOf & binaryProblems). */
function fakeStaticLinuxX64(): Buffer {
  const buf = Buffer.alloc(128, 0);
  buf.writeUInt32BE(0x7f454c46, 0); // ELF magic
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(62, 18); // x86-64
  buf.writeBigUInt64LE(64n, 32); // e_phoff
  buf.writeUInt16LE(56, 54); // e_phentsize
  buf.writeUInt16LE(1, 56); // e_phnum
  buf.writeUInt32LE(1, 64); // PT_LOAD (no PT_INTERP -> static)
  return buf;
}

/** Build a real ZIP archive in memory (stored or deflated, with optional tampering hooks for attack tests). */
function makeZip(entries: Array<{ name: string; data: Buffer; method?: 0 | 8; flags?: number; externalAttrs?: number; crcOverride?: number; uncompSizeOverride?: number }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.method ?? 8;
    const payload = method === 0 ? e.data : deflateRawSync(e.data);
    const crc = e.crcOverride ?? (crc32(e.data) >>> 0);
    const flags = e.flags ?? 0;
    const uncomp = e.uncompSizeOverride ?? e.data.length;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(uncomp, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncomp, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(e.externalAttrs ?? ((0o100644 << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function baseTree() {
  return [
    { mode: "100644", type: "blob", id: "10".repeat(20), path: "package.json" },
    { mode: "100644", type: "blob", id: "11".repeat(20), path: "CHANGELOG.md" },
    { mode: "100644", type: "blob", id: "12".repeat(20), path: "src/server/pages.ts" },
    { mode: "100644", type: "blob", id: "13".repeat(20), path: "src/lfs-allowlist.json" },
    { mode: "100644", type: "blob", id: "14".repeat(20), path: "tui/rust-toolchain.toml" },
    { mode: "100644", type: "blob", id: "15".repeat(20), path: "tui/Cargo.toml" },
    { mode: "100644", type: "blob", id: "16".repeat(20), path: "tui/Cargo.lock" },
    { mode: "100644", type: "blob", id: "17".repeat(20), path: "tui/crates/toolroll-api/src/contract-digest.txt" },
    { mode: "100644", type: "blob", id: "18".repeat(20), path: "tui/crates/toolroll-tui/src/app.rs" },
    { mode: "100644", type: "blob", id: "19".repeat(20), path: "tui/crates/toolroll-engine/src/lib.rs" },
    { mode: "100755", type: "blob", id: "1a".repeat(20), path: "scripts/tui-build.mjs" },
    { mode: "100755", type: "blob", id: "1b".repeat(20), path: "scripts/engine-build.mjs" },
    { mode: "100644", type: "blob", id: "1c".repeat(20), path: ".github/workflows/package-build.yml" },
  ];
}

describe("package-reuse input fingerprinting", () => {
  test("ignores unrelated files while hashing every build input path and file mode independently per kind", () => {
    const t0 = baseTree();
    const tui0 = inputFingerprint(t0, "tui");
    const eng0 = inputFingerprint(t0, "engine");
    expect(tui0).toMatch(/^[0-9a-f]{64}$/);
    expect(eng0).toMatch(/^[0-9a-f]{64}$/);
    expect(tui0).not.toBe(eng0);

    // Changing release metadata or TS app code leaves both fingerprints identical.
    const bumpOnly = t0.map(e => (e.path === "package.json" || e.path === "CHANGELOG.md" || e.path === "src/server/pages.ts" ? { ...e, id: "ff".repeat(20) } : e));
    expect(inputFingerprint(bumpOnly, "tui")).toBe(tui0);
    expect(inputFingerprint(bumpOnly, "engine")).toBe(eng0);
    expect(unchangedFingerprint(t0, bumpOnly, "tui")).toBe(tui0);
    expect(unchangedFingerprint(t0, [], "engine")).toBeNull();

    // Changing toolroll-tui invalidates tui only, not engine.
    const tuiEdit = t0.map(e => (e.path === "tui/crates/toolroll-tui/src/app.rs" ? { ...e, id: "ee".repeat(20) } : e));
    expect(inputFingerprint(tuiEdit, "tui")).not.toBe(tui0);
    expect(inputFingerprint(tuiEdit, "engine")).toBe(eng0);
    expect(unchangedFingerprint(t0, tuiEdit, "tui")).toBeNull();
    expect(unchangedFingerprint(t0, tuiEdit, "engine")).toBe(eng0);

    // Changing toolroll-engine or lfs-allowlist invalidates engine only, not tui.
    for (const path of ["tui/crates/toolroll-engine/src/lib.rs", "src/lfs-allowlist.json", "scripts/engine-build.mjs"]) {
      const engEdit = t0.map(e => (e.path === path ? { ...e, id: "dd".repeat(20) } : e));
      expect(inputFingerprint(engEdit, "engine"), path).not.toBe(eng0);
      expect(inputFingerprint(engEdit, "tui"), path).toBe(tui0);
    }

    // Shared inputs (toolchain, Cargo.lock, package-build.yml, scripts/tui-build.mjs) invalidate both.
    for (const path of ["tui/rust-toolchain.toml", "tui/Cargo.lock", "tui/Cargo.toml", "scripts/tui-build.mjs", ".github/workflows/package-build.yml"]) {
      const shared = t0.map(e => (e.path === path ? { ...e, id: "cc".repeat(20) } : e));
      expect(inputFingerprint(shared, "tui"), path).not.toBe(tui0);
      expect(inputFingerprint(shared, "engine"), path).not.toBe(eng0);
      expect(unchangedFingerprint(t0, shared, "engine"), path).toBeNull();
      expect(unchangedFingerprint(t0, shared, "tui"), path).toBeNull();
    }

    // Mode change also changes the fingerprint; empty tree returns null.
    const modeEdit = t0.map(e => (e.path === "scripts/tui-build.mjs" ? { ...e, mode: "100644" } : e));
    expect(inputFingerprint(modeEdit, "tui")).not.toBe(tui0);
    expect(inputFingerprint([], "tui")).toBeNull();

    // Ancestor Cargo / rustup configs (.cargo/**, tui/.cargo/**, rust-toolchain*) invalidate BOTH tui and engine.
    for (const extraPath of [
      ".cargo/config.toml",
      ".cargo/config",
      "tui/.cargo/config.toml",
      "rust-toolchain.toml",
      "rust-toolchain",
      "tui/rust-toolchain",
    ]) {
      const withExtra = [...t0, { mode: "100644", type: "blob", id: "ab".repeat(20), path: extraPath }];
      expect(inputFingerprint(withExtra, "tui"), extraPath).not.toBe(tui0);
      expect(inputFingerprint(withExtra, "engine"), extraPath).not.toBe(eng0);
    }
  });
});

describe("package-reuse redirect and ZIP archive security", () => {
  test("accepts only HTTPS GitHub/Azure artifact blob hosts without credentials", () => {
    expect(isTrustedArtifactRedirect("https://productionresultssa5.blob.core.windows.net/actions-results/abc.zip?sig=xyz")).toBe(true);
    expect(isTrustedArtifactRedirect("https://objects-origin.githubusercontent.com/artifact.zip")).toBe(true);
    for (const bad of [
      "",
      "http://productionresultssa5.blob.core.windows.net/a.zip",
      "https://user:pass@productionresultssa5.blob.core.windows.net/a.zip",
      "https://evil.example/a.zip",
      "https://blob.core.windows.net.evil.example/a.zip",
      "https://127.0.0.1/a.zip",
      "file:///etc/passwd",
    ]) {
      expect(isTrustedArtifactRedirect(bad), bad).toBe(false);
    }
  });

  test("readZipEntries extracts valid archives and refuses symlinks, traversal, encryption, CRC tampering, ZIP64 and zip bombs", () => {
    const bin = fakeStaticLinuxX64();
    const report = Buffer.from(JSON.stringify({ platform: "linux-x64", profile: "release", sha256: sha256(bin), problems: [] }));
    const goodZip = makeZip([
      { name: "bin/linux-x64/toolroll-tui", data: bin, method: 8 },
      { name: "reports/linux-x64.json", data: report, method: 0 },
    ]);
    const files = readZipEntries(goodZip);
    expect([...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(["bin/linux-x64/toolroll-tui", "reports/linux-x64.json"]);
    expect(verifyArtifactArchive(files, { kind: "tui", platform: "linux-x64" }).ok).toBe(true);

    // Attack cases rejected by readZipEntries:
    expect(() => readZipEntries(makeZip([{ name: "../escape", data: Buffer.from("x") }]))).toThrow(/unsafe zip entry path/);
    expect(() => readZipEntries(makeZip([{ name: "/abs/path", data: Buffer.from("x") }]))).toThrow(/unsafe zip entry path/);
    expect(() => readZipEntries(makeZip([{ name: "bin\\win", data: Buffer.from("x") }]))).toThrow(/unsafe zip entry path/);
    expect(() => readZipEntries(makeZip([{ name: "bin/linux-x64/toolroll-tui", data: bin, externalAttrs: (0o120777 << 16) >>> 0 }]))).toThrow(/non-regular Unix entry/);
    expect(() => readZipEntries(makeZip([{ name: "bin/linux-x64/toolroll-tui", data: bin, flags: 0x01 }]))).toThrow(/encrypted/);
    expect(() => readZipEntries(makeZip([{ name: "bin/linux-x64/toolroll-tui", data: bin, crcOverride: 0x12345678 }]))).toThrow(/CRC32 mismatch/);
    expect(() => readZipEntries(makeZip([{ name: "bin/linux-x64/toolroll-tui", data: bin, uncompSizeOverride: 0xffffffff }]))).toThrow(/ZIP64/);
    expect(() => readZipEntries(makeZip([{ name: "bin/linux-x64/toolroll-tui", data: Buffer.alloc(1024) }]), { maxUncompressed: 512 })).toThrow(/exceeds limit/);
    expect(() => readZipEntries(makeZip([
      { name: "reports/linux-x64.json", data: report },
      { name: "reports/linux-x64.json", data: report },
    ]))).toThrow(/duplicate/);

    // Attack cases rejected by verifyArtifactArchive:
    const badSha = new Map(files);
    badSha.set("bin/linux-x64/toolroll-tui", Buffer.concat([bin, Buffer.from([0])]));
    expect(verifyArtifactArchive(badSha, { kind: "tui", platform: "linux-x64" })).toMatchObject({ ok: false });

    const extraFile = new Map(files);
    extraFile.set("bin/linux-x64/extra", Buffer.from("evil"));
    expect(verifyArtifactArchive(extraFile, { kind: "tui", platform: "linux-x64" })).toMatchObject({ ok: false });

    const ciProfile = new Map(files);
    ciProfile.set("reports/linux-x64.json", Buffer.from(JSON.stringify({ platform: "linux-x64", profile: "ci", sha256: sha256(bin), problems: [] })));
    expect(verifyArtifactArchive(ciProfile, { kind: "tui", platform: "linux-x64" })).toMatchObject({ ok: false });

    const withProblems = new Map(files);
    withProblems.set("reports/linux-x64.json", Buffer.from(JSON.stringify({ platform: "linux-x64", profile: "release", sha256: sha256(bin), problems: ["bad"] })));
    expect(verifyArtifactArchive(withProblems, { kind: "tui", platform: "linux-x64" })).toMatchObject({ ok: false });
  });
});

describe("package-reuse provenance trust rules", () => {
  const ancestors = new Set([SHA_A, SHA_B]);

  test("workflowIs rejects spoofed workflow paths", () => {
    expect(workflowIs(".github/workflows/publish.yml", ".github/workflows/publish.yml")).toBe(true);
    expect(workflowIs(".github/workflows/publish.yml@refs/tags/v0.9.159", ".github/workflows/publish.yml")).toBe(true);
    expect(workflowIs(".github/workflows/publish.yml@evil.yml", ".github/workflows/publish.yml")).toBe(false);
  });

  test("classifyMainRun accepts only trusted main publish/bundle runs and refuses forks, non-ancestors, PRs and non-main branches", () => {
    const goodPublish = {
      id: 100, run_attempt: 1, status: "completed", conclusion: "success",
      path: ".github/workflows/publish.yml", event: "push", head_sha: SHA_A, head_branch: "v0.9.159",
      repository: { full_name: REPO }, head_repository: { full_name: REPO },
    };
    expect(classifyMainRun(goodPublish, { repo: REPO, ancestors, platform: "darwin-x64" })).toEqual({
      ok: true, workflow: ".github/workflows/publish.yml", jobName: "package / binary · darwin-x64",
    });

    const goodNightly = {
      ...goodPublish, path: ".github/workflows/tui-bundle.yml", event: "schedule", head_branch: "main",
    };
    expect(classifyMainRun(goodNightly, { repo: REPO, ancestors, platform: "linux-x64" })).toEqual({
      ok: true, workflow: ".github/workflows/tui-bundle.yml", jobName: "workbench bundle / binary · linux-x64",
    });

    const badCases: Array<[string, Record<string, unknown>]> = [
      ["fork head repo", { ...goodPublish, head_repository: { full_name: "attacker/toolroll" } }],
      ["commit not ancestor on main", { ...goodPublish, head_sha: SHA_C }],
      ["pull_request event", { ...goodNightly, event: "pull_request" }],
      ["workflow_dispatch on non-main branch", { ...goodNightly, event: "workflow_dispatch", head_branch: "feature" }],
      ["incomplete run", { ...goodPublish, status: "in_progress" }],
      ["failed run", { ...goodPublish, conclusion: "failure" }],
      ["unrelated workflow", { ...goodPublish, path: ".github/workflows/ci.yml" }],
    ];
    for (const [label, run] of badCases) {
      expect(classifyMainRun(run, { repo: REPO, ancestors, platform: "darwin-x64" }).ok, label).toBe(false);
    }
  });

  test("mergedPrRunProblem accepts proven squash-merged PR runs and rejects every bypass attempt", () => {
    const baseInput = () => ({
      repo: REPO,
      mergeSha: SHA_A,
      ancestors,
      platform: "darwin-x64",
      run: {
        id: 200, run_attempt: 1, status: "completed", conclusion: "success",
        path: ".github/workflows/tui-bundle.yml", event: "pull_request",
        head_sha: SHA_C, head_branch: "feat-tui",
        repository: { full_name: REPO }, head_repository: { full_name: REPO },
        pull_requests: [{
          number: 590,
          base: { ref: "main", repo: { url: `https://api.github.com/repos/${REPO}` } },
          head: { sha: SHA_C, ref: "feat-tui", repo: { url: `https://api.github.com/repos/${REPO}` } },
        }],
      },
      commitM: { sha: SHA_A, tree: { sha: TREE_1 }, parents: [{ sha: SHA_P }] },
      pr: {
        number: 590, merged_at: "2026-12-10T10:00:00Z", merge_commit_sha: SHA_A,
        base: { ref: "main", repo: { full_name: REPO } },
        head: { sha: SHA_C, ref: "feat-tui", repo: { full_name: REPO } },
      },
      pullsM: [{
        number: 590, merged_at: "2026-12-10T10:00:00Z", merge_commit_sha: SHA_A,
        base: { ref: "main", repo: { full_name: REPO } },
        head: { sha: SHA_C, ref: "feat-tui", repo: { full_name: REPO } },
      }],
      headCommit: { sha: SHA_C, tree: { sha: TREE_1 } },
      comparison: { base_commit: { sha: SHA_C }, ahead_by: 1, merge_base_commit: { sha: SHA_P }, commits: [{ sha: SHA_A }] },
      timeline: [{ event: "committed" }, { event: "merged" }],
      branchPulls: null as unknown,
      jobs: [{
        id: 1, run_id: 200, head_sha: SHA_C, name: "workbench bundle / binary · darwin-x64",
        status: "completed", conclusion: "success", completed_at: "2026-12-10T09:55:00Z",
      }],
    });

    expect(mergedPrRunProblem(baseInput())).toBeNull();

    // Empty pull_requests array (post-merge branch deletion) passes only when branchPulls proves uniqueness.
    const emptyBinding = baseInput();
    emptyBinding.run.pull_requests = [];
    emptyBinding.branchPulls = [emptyBinding.pr];
    expect(mergedPrRunProblem(emptyBinding)).toBeNull();

    const emptyAmbiguous = baseInput();
    emptyAmbiguous.run.pull_requests = [];
    emptyAmbiguous.branchPulls = [emptyAmbiguous.pr, { ...emptyAmbiguous.pr, number: 591 }];
    expect(mergedPrRunProblem(emptyAmbiguous)).toMatch(/invalid pull request binding/);

    // Tree mismatch between PR head and squash merge commit: refused.
    const treeMismatch = baseInput();
    treeMismatch.headCommit.tree.sha = TREE_2;
    expect(mergedPrRunProblem(treeMismatch)).toMatch(/tree differs/);

    // Base retargeting: refused.
    const retargeted = baseInput();
    retargeted.timeline.push({ event: "base_ref_changed" });
    expect(mergedPrRunProblem(retargeted)).toMatch(/base changed/);

    // Job finished after merge: refused.
    const lateJob = baseInput();
    lateJob.jobs[0]!.completed_at = "2026-12-10T10:05:00Z";
    expect(mergedPrRunProblem(lateJob)).toMatch(/before pull request merged/);

    // Unmerged / non-ancestor merge commit: refused.
    const nonAncestor = baseInput();
    nonAncestor.ancestors = new Set([SHA_B]);
    expect(mergedPrRunProblem(nonAncestor)).toMatch(/not a verified ancestor/);

    // Fork run: refused.
    const forkRun = baseInput();
    forkRun.run.head_repository.full_name = "evil/toolroll";
    expect(mergedPrRunProblem(forkRun)).toMatch(/repository mismatch/);

    // Skipped job: refused.
    expect(binaryJobProblem([{ id: 1, run_id: 200, head_sha: SHA_C, name: "package / binary · linux-x64", status: "completed", conclusion: "skipped" }], {
      runId: 200, headSha: SHA_C, jobName: "package / binary · linux-x64",
    })).toMatch(/conclusion=skipped/);
  });
});

describe("package-reuse end-to-end tryReuseKind & materializeAndVerify", () => {
  test("reuses verified binary from Class 1 publish run, skips tampered newer run, and fails closed with cleanup on self-check mismatch", async () => {
    const dir = tempDir();
    const tuiBinDir = join(dir, "tui-bin");
    const tuiReportsDir = join(dir, "tui-reports");
    const engBinDir = join(dir, "eng-bin");
    const engReportsDir = join(dir, "eng-reports");

    const contract = readFileSync(join(import.meta.dirname, "..", "tui", "crates", "toolroll-api", "src", "contract-digest.txt"), "utf8").trim();
    const engExpected = expectedContract();
    const bin = fakeStaticLinuxX64();
    const binSha = sha256(bin);

    const badZip = makeZip([
      { name: "bin/linux-x64/toolroll-tui", data: bin },
      { name: "reports/linux-x64.json", data: Buffer.from(JSON.stringify({ platform: "linux-x64", profile: "release", sha256: "0".repeat(64), problems: [] })) },
    ]);
    const goodTuiZip = makeZip([
      { name: "bin/linux-x64/toolroll-tui", data: bin },
      { name: "reports/linux-x64.json", data: Buffer.from(JSON.stringify({ platform: "linux-x64", profile: "release", sha256: binSha, problems: [] })) },
    ]);
    const goodEngZip = makeZip([
      { name: "bin/linux-x64/toolroll-engine", data: bin },
      { name: "reports/linux-x64.json", data: Buffer.from(JSON.stringify({ platform: "linux-x64", target: "linux-x64", profile: "release", sha256: binSha, problems: [] })) },
    ]);

    const publishRuns = [
      {
        id: 501, run_attempt: 1, status: "completed", conclusion: "success",
        path: ".github/workflows/publish.yml", event: "push", head_sha: SHA_A, head_branch: "v0.9.159",
        repository: { full_name: REPO }, head_repository: { full_name: REPO },
      },
      {
        id: 500, run_attempt: 1, status: "completed", conclusion: "success",
        path: ".github/workflows/publish.yml", event: "push", head_sha: SHA_B, head_branch: "v0.9.158",
        repository: { full_name: REPO }, head_repository: { full_name: REPO },
      },
    ];

    const api = async (path: string) => {
      if (path.includes("/runs/501/attempts/1/jobs")) return { total_count: 1, jobs: [{ id: 1, run_id: 501, head_sha: SHA_A, name: "package / binary · linux-x64", status: "completed", conclusion: "success" }] };
      if (path.includes("/runs/500/attempts/1/jobs")) return { total_count: 1, jobs: [{ id: 2, run_id: 500, head_sha: SHA_B, name: "package / binary · linux-x64", status: "completed", conclusion: "success" }] };
      if (path.includes("/runs/501/artifacts")) return { total_count: 2, artifacts: [{ id: 901, name: "workbench-linux-x64", expired: false }, { id: 902, name: "engine-linux-x64", expired: false }] };
      if (path.includes("/runs/500/artifacts")) return { total_count: 2, artifacts: [{ id: 801, name: "workbench-linux-x64", expired: false }, { id: 802, name: "engine-linux-x64", expired: false }] };
      throw new Error(`unexpected api path: ${path}`);
    };
    const downloadZip = async (_repo: string, id: number) => {
      if (id === 901) return badZip; // newer run 501 has sha mismatch -> must be rejected and fall back to 500
      if (id === 801) return goodTuiZip;
      if (id === 902) return goodEngZip;
      throw new Error(`unexpected artifact ${id}`);
    };

    const tuiResult = await tryReuseKind({
      kind: "tui", platform: "linux-x64", repo: REPO, ref: SHA_A,
      ancestors: new Set([SHA_A, SHA_B]),
      wantedFingerprint: "fp-match",
      fingerprintOfCommit: () => "fp-match",
      publishRuns, bundleRuns: [],
      outBinDir: tuiBinDir, outReportsDir: tuiReportsDir,
      api, downloadZip,
      materialize: opts => materializeAndVerify({
        ...opts,
        runTools: () => ({ file: null, lipo: null, codesign: null }),
        signDarwin: () => {},
        selfCheck: () => `toolroll-tui 0.1.0 contract ${contract}`,
      }),
    });
    expect(tuiResult).toMatchObject({ ok: true, runId: 500, sha: SHA_B });
    expect(lstatSync(join(tuiBinDir, "linux-x64", "toolroll-tui")).mode & 0o777).toBe(0o755);
    expect(reportMismatches(tuiBinDir, tuiReportsDir, ["linux-x64"])).toEqual([]);

    const engResult = await tryReuseKind({
      kind: "engine", platform: "linux-x64", repo: REPO, ref: SHA_A,
      ancestors: new Set([SHA_A, SHA_B]),
      wantedFingerprint: "fp-match",
      fingerprintOfCommit: () => "fp-match",
      publishRuns, bundleRuns: [],
      outBinDir: engBinDir, outReportsDir: engReportsDir,
      api, downloadZip,
      materialize: opts => materializeAndVerify({
        ...opts,
        runTools: () => ({ file: null, lipo: null, codesign: null }),
        signDarwin: () => {},
        selfCheck: () => `toolroll-engine 0.1.0 schema ${engExpected.schemaVersion} shape ${engExpected.baselineShapeSha256} sqlite 3.54.1`,
      }),
    });
    expect(engResult).toMatchObject({ ok: true, runId: 501, sha: SHA_A });
    expect(engineReportMismatches(engBinDir, engReportsDir, ["linux-x64"])).toEqual([]);

    // Self-check contract mismatch fails closed and removes any written files.
    const badDir = tempDir();
    const refused = materializeAndVerify({
      kind: "tui", platform: "linux-x64", binBytes: bin,
      outBinDir: join(badDir, "bin"), outReportsDir: join(badDir, "reports"),
      source: { workflow: ".github/workflows/publish.yml", run_id: 500, sha: SHA_B },
      runTools: () => ({ file: null, lipo: null, codesign: null }),
      signDarwin: () => {},
      selfCheck: () => `toolroll-tui 0.1.0 contract ${"0".repeat(64)}`,
    });
    expect(refused.ok).toBe(false);
    expect(existsSync(join(badDir, "bin", "linux-x64", "toolroll-tui"))).toBe(false);
    expect(existsSync(join(badDir, "reports", "linux-x64.json"))).toBe(false);
  });

  test("Class 2 PR reuse checks binary job presence before fetching extra squash-merge proof endpoints", async () => {
    const dir = tempDir();
    const called: string[] = [];
    const prRun = {
      id: 777, run_attempt: 1, status: "completed", conclusion: "success",
      path: ".github/workflows/tui-bundle.yml", event: "pull_request",
      head_sha: SHA_C, head_branch: "release-0.9.160",
      repository: { full_name: REPO }, head_repository: { full_name: REPO },
      pull_requests: [{
        number: 590,
        base: { ref: "main", repo: { url: `https://api.github.com/repos/${REPO}` } },
        head: { sha: SHA_C, ref: "release-0.9.160", repo: { url: `https://api.github.com/repos/${REPO}` } },
      }],
    };
    const api = async (path: string) => {
      called.push(path);
      if (path === `repos/${REPO}/pulls/590`) {
        return {
          number: 590, merged_at: "2026-12-10T15:40:00Z", merge_commit_sha: SHA_A,
          base: { ref: "main", repo: { full_name: REPO } },
          head: { sha: SHA_C, ref: "release-0.9.160", repo: { full_name: REPO } },
        };
      }
      if (path.includes("/runs/777/attempts/1/jobs")) {
        // release-* PR skipped binaries: only smoke job exists, no binary job.
        return { total_count: 1, jobs: [{ id: 1, run_id: 777, head_sha: SHA_C, name: "workbench bundle · ubuntu-24.04", status: "completed", conclusion: "success" }] };
      }
      throw new Error(`should not fetch heavy proof endpoint when binary job is absent: ${path}`);
    };
    const res = await tryReuseKind({
      kind: "tui", platform: "darwin-x64", repo: REPO, ref: SHA_A,
      ancestors: new Set([SHA_A]),
      wantedFingerprint: "fp-match",
      fingerprintOfCommit: () => "fp-match",
      publishRuns: [], bundleRuns: [prRun],
      outBinDir: join(dir, "bin"), outReportsDir: join(dir, "reports"),
      api, downloadZip: async () => { throw new Error("should not download"); },
    });
    expect(res.ok).toBe(false);
    expect(called.some(p => p.includes("/compare/") || p.includes("/timeline") || p.includes("/git/commits/"))).toBe(false);
  });

  test("binaryInputsChanged detects any tui or engine build input and ignores unrelated TS/version bumps; classifyMainRun accepts tui-bundle push on main", () => {
    expect(binaryInputsChanged(["package.json", "package-lock.json", "src/operate.ts", "CHANGELOG.md"])).toBe(false);
    expect(binaryInputsChanged(["tui/crates/toolroll-api/src/models.rs"])).toBe(true);
    expect(binaryInputsChanged(["tui/crates/toolroll-engine/src/schema-contract.json"])).toBe(true);
    expect(binaryInputsChanged(["src/lfs-allowlist.json"])).toBe(true);
    expect(binaryInputsChanged([".github/workflows/package-build.yml"])).toBe(true);
    expect(binaryInputsChanged(["scripts/engine-build.mjs"])).toBe(true);

    const pushOnMain = {
      id: 888, run_attempt: 1, status: "completed", conclusion: "success",
      path: ".github/workflows/tui-bundle.yml", event: "push",
      head_sha: SHA_A, head_branch: "main",
      repository: { full_name: REPO }, head_repository: { full_name: REPO },
    };
    expect(classifyMainRun(pushOnMain, { repo: REPO, ancestors: new Set([SHA_A]), platform: "darwin-x64" })).toEqual({
      ok: true,
      workflow: ".github/workflows/tui-bundle.yml",
      jobName: "workbench bundle / binary · darwin-x64",
    });
    expect(classifyMainRun({ ...pushOnMain, head_branch: "feature" }, { repo: REPO, ancestors: new Set([SHA_A]), platform: "darwin-x64" }).ok).toBe(false);
  });
});

describe("package-reuse on a pull request", () => {
  test("compares from the checked-out main base, asks only about published builds, and otherwise builds from source", () => {
    const dir = realpathSync(tempDir()), repo = join(dir, "repo"), calls = join(dir, "calls.txt"), hook = join(dir, "hook.mjs");
    const env = { PATH: process.env["PATH"], HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GITHUB_TOKEN: "test-only" };
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { env, encoding: "utf8" }).trim();
    const put = (path: string, text: string) => { mkdirSync(join(repo, path, ".."), { recursive: true }); writeFileSync(join(repo, path), text); };
    const commit = (path: string, text: string) => { put(path, text); git("add", "."); git("commit", "-qm", path); return git("rev-parse", "HEAD"); };
    mkdirSync(join(repo, "scripts"), { recursive: true });
    for (const name of ["deploy-git", "engine-build", "package-reuse", "release-verify", "tui-build"]) {
      copyFileSync(join(import.meta.dirname, "..", "scripts", `${name}.mjs`), join(repo, "scripts", `${name}.mjs`));
    }
    git("init", "-q", "-b", "main");
    put("tui/crates/toolroll-tui/src/app.rs", "// workbench");
    const base = commit("tui/crates/toolroll-engine/src/lib.rs", "// engine");
    git("update-ref", "refs/remotes/origin/main", base);
    const page = commit("src/page.ts", "export {};");
    commit("tui/crates/toolroll-tui/src/app.rs", "// changed");
    const both = commit("tui/crates/toolroll-engine/src/lib.rs", "// changed");
    git("checkout", "-q", "--detach", base);
    writeFileSync(hook, `import { appendFileSync } from "node:fs";
globalThis.fetch = async url => { appendFileSync(${JSON.stringify(calls)}, url + "\\n"); return Response.json({ workflow_runs: [] }); };`);

    const run = (from: string, head: string, event = "pull_request") => {
      rmSync(calls, { force: true });
      const out = spawnSync(process.execPath, ["--import", hook, join(repo, "scripts", "package-reuse.mjs"), "try", "--repo", REPO, "--ref", head,
        "--base", from, "--event", event, "--platform", "linux-x64", ...["tui-bin", "tui-reports", "engine-bin", "engine-reports"].flatMap(name => [`--${name}`, join(dir, name)])], { env, encoding: "utf8" });
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout).toBe("tui_reused=false\nengine_reused=false\n");
      return { said: out.stderr, asked: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
    };

    const unchanged = run(base, page);
    expect(unchanged.said).toContain("no trusted reusable tui binary matched");
    expect(unchanged.asked).toHaveLength(1);
    expect(unchanged.asked[0]).toContain("/actions/workflows/publish.yml/runs");
    // Each of these must stop before GitHub is asked for anything.
    expect(run(base, both).asked).toEqual([]);
    expect(run("main", page)).toMatchObject({ said: expect.stringContaining("ineligible"), asked: [] });
    expect(run(base, page, "schedule")).toMatchObject({ said: expect.stringContaining("ineligible"), asked: [] });
    git("checkout", "-q", "--detach", page);
    expect(run(base, page)).toMatchObject({ said: expect.stringContaining("checkout does not match the PR base"), asked: [] });
    // A checkout that matches but was never on main is refused too.
    expect(run(page, page).asked).toEqual([]);
  });
});
