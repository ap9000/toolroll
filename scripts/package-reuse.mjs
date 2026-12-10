#!/usr/bin/env node
/**
 * Trusted binary reuse for `.github/workflows/package-build.yml` on release tag pushes.
 *
 * Most releases only change TypeScript, UI, docs, or one of the two Rust binaries (toolroll-tui / toolroll-engine),
 * yet `package-build.yml` spent ~8m20s rebuilding both Rust binaries from scratch on `macos-15-intel` (82% of
 * `publish.yml`'s wall time).
 *
 * This helper looks for an already-built `workbench-<platform>` or `engine-<platform>` artifact from a prior trusted
 * run of `package-build.yml` whose inputs for that binary are blob-for-blob and mode-for-mode identical to the commit
 * being released, downloads it safely, and re-verifies it natively on this runner before accepting it:
 *
 * Trust rules (fail closed to compiling from source on any mismatch, gap, or error):
 * 1. Only runs on `push` events where `ref` is a verified ancestor of `origin/main` (read through `deploy-git.mjs`,
 *    never trusting repository git config or transports). Pull requests and nightly schedules never reuse.
 * 2. Only accepts artifacts from completed, successful runs in this exact repository (`repository` and
 *    `head_repository` both equal `--repo`) of:
 *      - `.github/workflows/publish.yml` (`event === "push"`) whose `head_sha` is an ancestor of `ref`;
 *      - `.github/workflows/tui-bundle.yml` (`event === "schedule"` or `"workflow_dispatch"`, `head_branch === "main"`)
 *        whose `head_sha` is an ancestor of `ref`;
 *      - `.github/workflows/tui-bundle.yml` (`event === "pull_request"`) ONLY when its `head_sha` is proven (by the
 *        same squash-merge proof as `scripts/release-verify.mjs`) to have the exact same tree as a squash-merged commit
 *        on `ref`'s first-parent `main` history, with no `base_ref_changed` and its binary job completed before merge.
 * 3. Every input file that affects the binary (Rust toolchain, Cargo.toml, Cargo.lock, crate sources, build scripts,
 *    shared tables like `src/lfs-allowlist.json`, and `.github/workflows/package-build.yml`) must have the exact same
 *    git blob id and mode at the source commit as at `ref` (verified via `deploy-git.mjs` `treeOf`).
 * 4. The specific binary job (`package / binary · <platform>` or `workbench bundle / binary · <platform>`) must have
 *    concluded `success` in the run's latest attempt.
 * 5. The artifact zip is downloaded via GitHub API `redirect: "manual"`, the 302 Location is restricted to HTTPS on
 *    GitHub/Azure artifact blob hosts and fetched WITHOUT the Authorization header, and the zip is parsed directly
 *    (rejecting ZIP64, encryption, symlinks, traversal, extra files, oversize entries, and CRC32 mismatches).
 * 6. Before running anything, the binary's SHA-256 must match the artifact's `reports/<platform>.json` (`profile:
 *    "release"`, `problems: []`). On macOS it is ad-hoc signed and `codesign -v --strict` verified. Then
 *    `binaryProblems` and the binary's native `--version` self-check run ON THIS RUNNER against THIS checkout's
 *    `contract-digest.txt` / `schema-contract.json`, and a fresh report is written for `assemble`'s `--adopt`/`--verify`.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";
import { readGit, treeOf } from "./deploy-git.mjs";
import { ENGINE_BINARY, bundledEngine, engineSelfCheckProblems, expectedContract } from "./engine-build.mjs";
import { BINARY as TUI_BINARY, PLATFORMS, binaryProblems, bundled as bundledTui, selfCheckProblems } from "./tui-build.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TRUSTED_BLOB_HOST = /^(?:[a-z0-9-]+\.)*(?:blob\.core\.windows\.net|githubusercontent\.com)$/i;
const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const ANCESTOR_LIMIT = 100;

export const KIND_SPECS = Object.freeze({
  tui: Object.freeze({
    binary: TUI_BINARY,
    artifactPrefix: "workbench-",
    files: [
      "tui/rust-toolchain.toml",
      "tui/rust-toolchain",
      "rust-toolchain.toml",
      "rust-toolchain",
      "tui/Cargo.toml",
      "tui/Cargo.lock",
      "scripts/tui-build.mjs",
      ".github/workflows/package-build.yml",
    ],
    prefixes: [
      "tui/crates/toolroll-api/",
      "tui/crates/toolroll-tui/",
      "tui/.cargo/",
      ".cargo/",
    ],
  }),
  engine: Object.freeze({
    binary: ENGINE_BINARY,
    artifactPrefix: "engine-",
    files: [
      "tui/rust-toolchain.toml",
      "tui/rust-toolchain",
      "rust-toolchain.toml",
      "rust-toolchain",
      "tui/Cargo.toml",
      "tui/Cargo.lock",
      "src/lfs-allowlist.json",
      "scripts/engine-build.mjs",
      "scripts/tui-build.mjs",
      ".github/workflows/package-build.yml",
    ],
    prefixes: [
      "tui/crates/toolroll-engine/",
      "tui/.cargo/",
      ".cargo/",
    ],
  }),
});

export const WORKFLOW_META = Object.freeze({
  publish: Object.freeze({
    file: ".github/workflows/publish.yml",
    apiPath: "publish.yml",
    jobPrefix: "package / binary · ",
  }),
  bundle: Object.freeze({
    file: ".github/workflows/tui-bundle.yml",
    apiPath: "tui-bundle.yml",
    jobPrefix: "workbench bundle / binary · ",
  }),
});

const sha256Hex = bytes => createHash("sha256").update(bytes).digest("hex");
const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN;

/** Same workflow-path match rule as scripts/release-verify.mjs and src/release.ts. */
export function workflowIs(path, file) {
  if (typeof path !== "string") return false;
  if (path === file) return true;
  const ref = path.startsWith(`${file}@`) ? path.slice(file.length + 1) : "";
  return /^[A-Za-z0-9._+/-]+$/.test(ref) && !/\.ya?ml$/i.test(ref);
}

/** Whether a tree path is a build input for `kind` ("tui" | "engine"). */
export function isKindInput(path, kind) {
  const spec = KIND_SPECS[kind];
  if (spec === undefined || typeof path !== "string") return false;
  return spec.files.includes(path) || spec.prefixes.some(prefix => path.startsWith(prefix));
}

/** Whether any changed path affects either bundled Rust binary (`tui` or `engine`). */
export function binaryInputsChanged(paths) {
  if (!Array.isArray(paths)) return true;
  return paths.some(path => isKindInput(path, "tui") || isKindInput(path, "engine"));
}

/**
 * Deterministic SHA-256 fingerprint over all verified tree entries (`mode`, `type`, `id`, `path`) that affect `kind`.
 * Returns null if `kind` is invalid or no inputs exist in the tree.
 */
export function inputFingerprint(entries, kind) {
  if (!Array.isArray(entries) || KIND_SPECS[kind] === undefined) return null;
  const matched = entries.filter(one => isKindInput(one?.path, kind));
  if (matched.length === 0) return null;
  matched.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = createHash("sha256");
  for (const one of matched) {
    hash.update(`${one.mode} ${one.type} ${one.id} ${one.path}\n`);
  }
  return hash.digest("hex");
}

/** Whether a GitHub artifact 302 redirect target is an allowed HTTPS blob host (never sends credentials there). */
export function isTrustedArtifactRedirect(location) {
  if (typeof location !== "string" || location === "") return false;
  let parsed;
  try { parsed = new URL(location); } catch { return false; }
  return parsed.protocol === "https:" && parsed.username === "" && parsed.password === ""
    && TRUSTED_BLOB_HOST.test(parsed.hostname);
}

/** Pure-Node Central Directory ZIP extractor: strict validation, bounded sizes, CRC32 check, zero symlinks/traversal. */
export function readZipEntries(buffer, { maxUncompressed = MAX_UNCOMPRESSED_BYTES } = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 22) throw new Error("zip too short");
  // Locate End of Central Directory (signature 0x06054b50) within the last 65,557 bytes.
  const minEocd = Math.max(0, buf.length - 22 - 0xffff);
  let eocd = -1;
  for (let i = buf.length - 22; i >= minEocd; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) throw new Error("zip has no end-of-central-directory record");
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("multi-disk or ZIP64 archives are not accepted");
  }
  if (cdOffset + cdSize > eocd) throw new Error("zip central directory out of bounds");
  const files = new Map();
  let pos = cdOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("corrupt zip central directory entry");
    }
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const externalAttrs = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) throw new Error("zip entry metadata truncated");
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;
    if ((flags & 0x01) !== 0) throw new Error(`encrypted zip entry: ${name}`);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error(`ZIP64 entry rejected: ${name}`);
    }
    // Reject symlinks or special Unix files regardless of claimed host OS in versionMadeBy.
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if (unixMode !== 0 && unixMode !== 0o100000) {
      throw new Error(`non-regular Unix entry rejected: ${name}`);
    }
    if (name === "" || name.startsWith("/") || name.endsWith("/") || /[\u0000-\u001f\\]/.test(name)
      || name.split("/").some(part => part === "" || part === "." || part === "..")) {
      throw new Error(`unsafe zip entry path: ${JSON.stringify(name)}`);
    }
    if (files.has(name)) throw new Error(`duplicate zip entry: ${name}`);
    if (uncompSize > maxUncompressed || totalUncompressed + uncompSize > maxUncompressed) {
      throw new Error(`zip uncompressed size exceeds limit (${maxUncompressed} bytes)`);
    }
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`corrupt local file header for ${name}`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) throw new Error(`zip entry data out of bounds: ${name}`);
    const compressed = buf.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else if (method === 8) {
      data = inflateRawSync(compressed, { maxOutputLength: maxUncompressed - totalUncompressed + 1 });
    } else {
      throw new Error(`unsupported zip compression method ${method} for ${name}`);
    }
    if (data.length !== uncompSize) throw new Error(`zip entry size mismatch for ${name}`);
    if ((crc32(data) >>> 0) !== expectedCrc) throw new Error(`zip CRC32 mismatch for ${name}`);
    totalUncompressed += data.length;
    files.set(name, data);
  }
  return files;
}

/** Validate the 2-file layout and SHA-256 of an extracted artifact BEFORE writing or running anything. */
export function verifyArtifactArchive(files, { kind, platform }) {
  const spec = KIND_SPECS[kind];
  if (spec === undefined || !Object.hasOwn(PLATFORMS, platform)) {
    return { ok: false, why: `unknown kind/platform (${kind}/${platform})` };
  }
  const binPath = `bin/${platform}/${spec.binary}`;
  const reportPath = `reports/${platform}.json`;
  const names = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const expectedNames = [binPath, reportPath].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (names.length !== expectedNames.length || names.some((n, i) => n !== expectedNames[i])) {
    return { ok: false, why: `unexpected archive entries: ${names.join(", ") || "(empty)"}` };
  }
  const binBytes = files.get(binPath);
  const reportRaw = files.get(reportPath);
  let report;
  try { report = JSON.parse(reportRaw.toString("utf8")); } catch { return { ok: false, why: "unreadable build report JSON" }; }
  if (report === null || typeof report !== "object" || Array.isArray(report)) return { ok: false, why: "invalid build report" };
  if (report.profile !== "release") return { ok: false, why: `report profile is ${JSON.stringify(report.profile)}, not "release"` };
  const reportPlatform = report.platform ?? report.target;
  if (reportPlatform !== platform) return { ok: false, why: `report platform is ${JSON.stringify(reportPlatform)}, not ${platform}` };
  if (!Array.isArray(report.problems) || report.problems.length !== 0) return { ok: false, why: "source build report has problems" };
  if (typeof report.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(report.sha256)) return { ok: false, why: "report missing valid sha256" };
  const actualSha = sha256Hex(binBytes);
  if (actualSha !== report.sha256) {
    return { ok: false, why: `binary sha256 ${actualSha.slice(0, 12)}… does not match report ${report.sha256.slice(0, 12)}…` };
  }
  return { ok: true, binBytes, report, sha256: actualSha };
}

/** Same branch-pull uniqueness check as scripts/release-verify.mjs. */
const onlyPullFrom = (branchPulls, number, { repo, branch }) => Array.isArray(branchPulls) && branchPulls.length === 1
  && branchPulls[0]?.number === number && branchPulls[0]?.base?.ref === "main" && branchPulls[0]?.base?.repo?.full_name === repo
  && branchPulls[0]?.head?.ref === branch && branchPulls[0]?.head?.repo?.full_name === repo;

/**
 * Verify that `run` is a trusted Class 1 run (publish.yml push, or tui-bundle.yml schedule/workflow_dispatch on main)
 * whose `head_sha` is in `ancestors` and belongs to `repo`. Returns `{ ok, workflow, jobName }` or `{ ok: false, why }`.
 */
export function classifyMainRun(run, { repo, ancestors, platform }) {
  if (run === null || typeof run !== "object") return { ok: false, why: "missing run" };
  if (run.status !== "completed" || run.conclusion !== "success") return { ok: false, why: "run not completed/success" };
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    return { ok: false, why: "invalid run id or attempt" };
  }
  if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo) {
    return { ok: false, why: "run repository mismatch" };
  }
  if (!SHA.test(run.head_sha ?? "") || !ancestors.has(run.head_sha)) {
    return { ok: false, why: "run commit is not a verified first-parent ancestor on main" };
  }
  if (workflowIs(run.path, WORKFLOW_META.publish.file) && run.event === "push") {
    return { ok: true, workflow: WORKFLOW_META.publish.file, jobName: `${WORKFLOW_META.publish.jobPrefix}${platform}` };
  }
  if (workflowIs(run.path, WORKFLOW_META.bundle.file)
    && (run.event === "push" || run.event === "schedule" || run.event === "workflow_dispatch")
    && run.head_branch === "main") {
    return { ok: true, workflow: WORKFLOW_META.bundle.file, jobName: `${WORKFLOW_META.bundle.jobPrefix}${platform}` };
  }
  return { ok: false, why: `untrusted workflow/event (${run.path} / ${run.event})` };
}

/**
 * Verify that a `tui-bundle.yml` `pull_request` run is the exact tested head of a squash-merged commit `mergeSha` in
 * `ancestors` (matching `scripts/release-verify.mjs` proof rules). Pure check over GitHub API responses.
 */
export function mergedPrRunProblem({ repo, run, mergeSha, ancestors, commitM, pullsM, pr, headCommit, comparison, timeline, branchPulls, jobs, platform }) {
  if (run === null || typeof run !== "object") return "missing run";
  if (run.status !== "completed" || run.conclusion !== "success") return "run not completed/success";
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return "invalid run id or attempt";
  if (!workflowIs(run.path, WORKFLOW_META.bundle.file) || run.event !== "pull_request") return "not a tui-bundle pull_request run";
  if (run.repository?.full_name !== repo || run.head_repository?.full_name !== repo) return "run repository mismatch";
  if (!SHA.test(mergeSha ?? "") || !ancestors.has(mergeSha)) return "merge commit is not a verified ancestor on main";
  if (commitM?.sha !== mergeSha || !SHA.test(commitM?.tree?.sha ?? "")) return "unreadable merge commit";
  if (!Array.isArray(commitM.parents) || commitM.parents.length !== 1 || !SHA.test(commitM.parents[0]?.sha ?? "")) return "not a single-parent squash merge";
  const merged = (Array.isArray(pullsM) ? pullsM : []).filter(p => p?.merged_at != null && p?.merge_commit_sha === mergeSha
    && p?.base?.ref === "main" && p?.base?.repo?.full_name === repo);
  if (merged.length !== 1) return `expected 1 merged pull request for ${mergeSha.slice(0, 7)}, found ${merged.length}`;
  const foundPr = merged[0];
  if (pr?.number !== foundPr.number) return "pull request mismatch";
  const head = foundPr.head?.sha, branch = foundPr.head?.ref;
  const mergedAt = timestamp(foundPr.merged_at);
  if (!Number.isSafeInteger(foundPr.number) || foundPr.number < 1 || !Number.isFinite(mergedAt)) return "missing pull request number or merge time";
  if (!SHA.test(head ?? "") || typeof branch !== "string" || branch === "" || foundPr.head?.repo?.full_name !== repo) return "pull request head not in repo";
  if (run.head_sha !== head || run.head_branch !== branch) return "run head does not match pull request head";
  if (headCommit?.sha !== head || headCommit?.tree?.sha !== commitM.tree.sha) return "pull request head tree differs from merged commit tree";
  if (comparison?.base_commit?.sha !== head || comparison?.ahead_by !== 1
    || comparison?.merge_base_commit?.sha !== commitM.parents[0].sha
    || !Array.isArray(comparison.commits) || comparison.commits.length !== 1 || comparison.commits[0]?.sha !== mergeSha) {
    return "not a single squash commit on the tested head's ancestry";
  }
  if (!Array.isArray(timeline) || timeline.some(ev => typeof ev?.event !== "string" || ev.event === "base_ref_changed")) {
    return "pull request base changed or timeline unreadable";
  }
  const bound = run.pull_requests;
  const bindingOk = Array.isArray(bound) && (bound.length === 0
    ? onlyPullFrom(branchPulls, foundPr.number, { repo, branch })
    : bound.length === 1 && bound[0]?.number === foundPr.number
      && bound[0]?.base?.ref === "main" && bound[0]?.base?.repo?.url === `https://api.github.com/repos/${repo}`
      && bound[0]?.head?.sha === head && bound[0]?.head?.ref === branch && bound[0]?.head?.repo?.url === `https://api.github.com/repos/${repo}`);
  if (!bindingOk) return "invalid pull request binding on run";
  const jobName = `${WORKFLOW_META.bundle.jobPrefix}${platform}`;
  const jobProblem = binaryJobProblem(jobs, { runId: run.id, headSha: head, jobName, completedBefore: mergedAt });
  if (jobProblem !== null) return jobProblem;
  return null;
}

/** Verify the run's latest attempt has exactly one completed, successful job of `jobName` on `headSha`. */
export function binaryJobProblem(jobs, { runId, headSha, jobName, completedBefore = null }) {
  if (!Array.isArray(jobs)) return "run jobs unreadable";
  const matching = jobs.filter(job => job?.name === jobName);
  if (matching.length !== 1) return `expected 1 job named ${jobName}, found ${matching.length}`;
  const job = matching[0];
  if (job.run_id !== runId || job.head_sha !== headSha) return `${jobName}: job run_id/head_sha mismatch`;
  if (job.status !== "completed" || job.conclusion !== "success") return `${jobName}: status=${job.status} conclusion=${job.conclusion}`;
  if (completedBefore !== null) {
    const doneAt = timestamp(job.completed_at);
    if (!Number.isFinite(doneAt) || doneAt > completedBefore) return `${jobName}: job did not complete before pull request merged`;
  }
  return null;
}

// ---- GitHub API & native verification helpers ----------------------------------------------------------------------

async function fetchApiJson(path) {
  const token = process.env.GITHUB_TOKEN;
  if (typeof token !== "string" || token === "") throw new Error("no GITHUB_TOKEN");
  const response = await fetch(`https://api.github.com/${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    redirect: "error",
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path.replace(/\?.*/, "")}`);
  return response.json();
}

async function fetchApiPages(api, path, key, identity) {
  const all = [], seen = new Set();
  let total;
  for (let page = 1; page <= 20; page += 1) {
    const body = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    const rows = key === undefined ? body : body?.[key];
    if (!Array.isArray(rows) || rows.length > 100) throw new Error(`${path}: unreadable page`);
    if (key !== undefined) {
      if (!Number.isSafeInteger(body.total_count) || body.total_count < 0 || (total !== undefined && total !== body.total_count)) {
        throw new Error(`${path}: unreadable or changing total`);
      }
      total = body.total_count;
    }
    for (const row of rows) {
      if (row === null || typeof row !== "object") throw new Error(`${path}: unreadable row`);
      if (identity !== undefined) {
        const id = row[identity];
        if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) throw new Error(`${path}: missing or duplicate ${identity}`);
        seen.add(id);
      }
      all.push(row);
    }
    if (total !== undefined && all.length > total) throw new Error(`${path}: too many rows`);
    if (rows.length < 100 || all.length === total) {
      if (total !== undefined && all.length !== total) throw new Error(`${path}: incomplete list`);
      return all;
    }
  }
  throw new Error(`${path}: pagination limit`);
}

/**
 * Download an artifact zip by id: 302 from GitHub API -> trusted blob host WITHOUT Authorization header, size-bounded.
 * @returns {Promise<Buffer>}
 */
async function downloadArtifactZip(repo, artifactId) {
  const token = process.env.GITHUB_TOKEN;
  if (typeof token !== "string" || token === "") throw new Error("no GITHUB_TOKEN");
  const initial = await fetch(`https://api.github.com/repos/${repo}/actions/artifacts/${artifactId}/zip`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    redirect: "manual",
  });
  if (initial.status !== 302) throw new Error(`artifact ${artifactId} download answered ${initial.status}, expected 302`);
  const location = initial.headers.get("location") ?? "";
  if (!isTrustedArtifactRedirect(location)) throw new Error(`artifact ${artifactId} redirect target rejected`);
  const blob = await fetch(location, { redirect: "error" });
  if (!blob.ok) throw new Error(`artifact ${artifactId} blob fetch answered ${blob.status}`);
  const contentLength = Number(blob.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_ZIP_BYTES) {
    throw new Error(`artifact ${artifactId} exceeds ${MAX_ZIP_BYTES} bytes`);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of blob.body) {
    total += chunk.length;
    if (total > MAX_ZIP_BYTES) throw new Error(`artifact ${artifactId} stream exceeds ${MAX_ZIP_BYTES} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function tool(command, args) {
  const ran = spawnSync(command, args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" }, timeout: 30_000 });
  return ran.error === undefined ? { status: ran.status, out: `${ran.stdout ?? ""}`.trim(), err: `${ran.stderr ?? ""}`.trim() } : null;
}

function toolsSay(platform, path) {
  const file = tool("file", ["-b", path]);
  const onMac = process.platform === "darwin" && PLATFORMS[platform]?.os === "darwin";
  const lipo = onMac ? tool("lipo", ["-archs", path]) : null;
  const codesign = onMac ? tool("codesign", ["-v", "--strict", path]) : null;
  return {
    file: file === null || file.status !== 0 ? null : file.out,
    lipo: lipo === null ? null : lipo.status === 0 ? lipo.out : `exit ${lipo.status}`,
    codesign: codesign === null ? null : codesign.status === 0 ? "valid" : codesign.err || `exit ${codesign.status}`,
  };
}

function runSelfCheck(binary) {
  const ran = spawnSync(binary, ["--version"], { encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
  return ran.status === 0 ? `${ran.stdout ?? ""}`.trim() : `exit ${ran.status ?? ran.signal ?? ran.error?.code}`;
}

/** Write verified bytes, ad-hoc sign on macOS, check binaryProblems + native --version self-check, write fresh report. */
export function materializeAndVerify({ kind, platform, binBytes, outBinDir, outReportsDir, source, packageRoot = root, runTools = toolsSay, selfCheck = runSelfCheck, signDarwin = /** @type {((path: string) => void) | null} */ (null) }) {
  const started = Date.now();
  const outPath = kind === "tui" ? bundledTui(outBinDir, platform) : bundledEngine(outBinDir, platform);
  const reportPath = join(outReportsDir, `${platform}.json`);
  const cleanup = () => {
    rmSync(outPath, { force: true });
    rmSync(reportPath, { force: true });
  };
  try {
    cleanup();
    mkdirSync(dirname(outPath), { recursive: true });
    const fd = openSync(outPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o755);
    try { writeSync(fd, binBytes); } finally { closeSync(fd); }
    if (PLATFORMS[platform].os === "darwin") {
      if (signDarwin !== null) {
        signDarwin(outPath);
      } else if (process.platform === "darwin") {
        execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", outPath]);
        execFileSync("/usr/bin/codesign", ["-v", "--strict", outPath]);
      } else {
        throw new Error(`${platform}: a macOS binary can only be signed and verified on macOS`);
      }
    }
    const st = lstatSync(outPath);
    const finalBytes = readFileSync(outPath);
    const problems = binaryProblems(platform, { mode: st.mode, isFile: st.isFile(), bytes: finalBytes, ...runTools(platform, outPath) });
    if (problems.length > 0) throw new Error(problems.join("; "));
    const host = `${process.platform}-${process.arch}`;
    if (platform !== host && signDarwin === null) {
      throw new Error(`refusing to reuse ${platform} on ${host} runner without native self-check`);
    }
    const line = selfCheck(outPath);
    if (kind === "tui") {
      const contract = readFileSync(join(packageRoot, "tui", "crates", "toolroll-api", "src", "contract-digest.txt"), "utf8").trim();
      const checkProblems = selfCheckProblems(platform, line, contract);
      if (checkProblems.length > 0) throw new Error(checkProblems.join("; "));
    } else {
      const expected = expectedContract(packageRoot);
      const checkProblems = engineSelfCheckProblems(platform, line, expected);
      if (checkProblems.length > 0) throw new Error(checkProblems.join("; "));
    }
    const finalSha = sha256Hex(finalBytes);
    const seconds = Math.round((Date.now() - started) / 100) / 10;
    const report = kind === "tui"
      ? { platform, profile: "release", sha256: finalSha, bytes: finalBytes.length, self_check: line, seconds, problems: [], reused_from: source }
      : { platform, target: platform, profile: "release", sha256: finalSha, bytes: finalBytes.length, size: finalBytes.length, selfCheck: line, seconds, problems: [], reused_from: source };
    mkdirSync(outReportsDir, { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    return { ok: true, report };
  } catch (error) {
    cleanup();
    return { ok: false, why: String(error?.message ?? error) };
  }
}

/** Find and verify a reusable artifact for one `kind` ("tui" | "engine") on `platform`. Always fails closed. */
export async function tryReuseKind({
  kind, platform, repo, ref, ancestors, wantedFingerprint, fingerprintOfCommit,
  publishRuns, bundleRuns, outBinDir, outReportsDir,
  api = fetchApiJson, downloadZip = downloadArtifactZip, packageRoot = root,
  materialize = materializeAndVerify,
}) {
  const artifactName = `${KIND_SPECS[kind].artifactPrefix}${platform}`;

  async function attemptCandidate(run, { workflow, jobName, sourceSha, completedBefore = null, precheckedJobs = null }) {
    // Check jobs on latest attempt before downloading anything.
    const jobs = precheckedJobs ?? await fetchApiPages(api, `repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs", "id");
    const jobErr = binaryJobProblem(jobs, { runId: run.id, headSha: run.head_sha, jobName, completedBefore });
    if (jobErr !== null) return { ok: false, why: `run ${run.id}: ${jobErr}` };
    const artifacts = await fetchApiPages(api, `repos/${repo}/actions/runs/${run.id}/artifacts`, "artifacts", "id");
    const matching = artifacts.filter(a => a?.name === artifactName && a?.expired === false && Number.isSafeInteger(a?.id) && a.id > 0);
    if (matching.length !== 1) return { ok: false, why: `run ${run.id}: found ${matching.length} live ${artifactName} artifacts` };
    const zipBytes = await downloadZip(repo, matching[0].id);
    const files = readZipEntries(zipBytes);
    const verified = verifyArtifactArchive(files, { kind, platform });
    if (!verified.ok) return { ok: false, why: `run ${run.id}: ${verified.why}` };
    const placed = materialize({
      kind, platform, binBytes: verified.binBytes, outBinDir, outReportsDir, packageRoot,
      source: { workflow, run_id: run.id, sha: sourceSha, artifact_id: matching[0].id },
    });
    if (!placed.ok) return { ok: false, why: `run ${run.id}: ${placed.why}` };
    return { ok: true, runId: run.id, workflow, sha: sourceSha, report: placed.report };
  }

  // Class 1: trusted main builds (publish.yml push + tui-bundle.yml schedule/workflow_dispatch on main), newest first.
  const class1 = [...publishRuns, ...bundleRuns]
    .filter(run => classifyMainRun(run, { repo, ancestors, platform }).ok)
    .sort((a, b) => b.id - a.id);

  for (const run of class1) {
    const info = classifyMainRun(run, { repo, ancestors, platform });
    if (!info.ok) continue;
    const fp = fingerprintOfCommit(run.head_sha, kind);
    if (fp === null || fp !== wantedFingerprint) continue;
    try {
      const got = await attemptCandidate(run, { workflow: info.workflow, jobName: info.jobName, sourceSha: run.head_sha });
      if (got.ok) return got;
      console.error(`package-reuse (${kind}): skipping ${got.why}`);
    } catch (error) {
      console.error(`package-reuse (${kind}): skipping run ${run.id}: ${String(error?.message ?? error)}`);
    }
  }

  // Class 2: proven squash-merged pull request runs of tui-bundle.yml whose tree equals a verified main ancestor.
  const owner = repo.split("/")[0];
  const prRuns = bundleRuns
    .filter(run => run?.status === "completed" && run?.conclusion === "success"
      && workflowIs(run?.path, WORKFLOW_META.bundle.file) && run?.event === "pull_request"
      && run?.repository?.full_name === repo && run?.head_repository?.full_name === repo
      && SHA.test(run?.head_sha ?? "") && typeof run?.head_branch === "string" && run.head_branch !== "")
    .sort((a, b) => b.id - a.id);

  for (const run of prRuns) {
    try {
      let pr = null, branchPulls = null;
      if (Array.isArray(run.pull_requests) && run.pull_requests.length === 1 && Number.isSafeInteger(run.pull_requests[0]?.number)) {
        pr = await api(`repos/${repo}/pulls/${run.pull_requests[0].number}`);
      } else if (Array.isArray(run.pull_requests) && run.pull_requests.length === 0) {
        branchPulls = await fetchApiPages(api, `repos/${repo}/pulls?state=all&head=${encodeURIComponent(`${owner}:${run.head_branch}`)}`, undefined, "number");
        if (branchPulls.length === 1) pr = branchPulls[0];
      }
      const mergeSha = pr?.merge_commit_sha;
      if (!SHA.test(mergeSha ?? "") || !ancestors.has(mergeSha)) continue;
      if (pr?.head?.sha !== run.head_sha || pr?.merged_at == null) continue;
      // Check local tree fingerprint on the merged commit BEFORE doing the rest of the squash-merge API calls.
      const fp = fingerprintOfCommit(mergeSha, kind);
      if (fp === null || fp !== wantedFingerprint) continue;
      // Check the binary job first (1 API call) before fetching the 5 squash-merge proof endpoints: release-* PR runs
      // skip tui-bundle.yml's binaries call, so checking jobs first avoids wasted API round-trips while keeping the
      // full mergedPrRunProblem proof mandatory before any download or reuse.
      const jobs = await fetchApiPages(api, `repos/${repo}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, "jobs", "id");
      const earlyJobProblem = binaryJobProblem(jobs, {
        runId: run.id,
        headSha: run.head_sha,
        jobName: `${WORKFLOW_META.bundle.jobPrefix}${platform}`,
        completedBefore: timestamp(pr.merged_at),
      });
      if (earlyJobProblem !== null) {
        console.error(`package-reuse (${kind}): skipping PR run ${run.id}: ${earlyJobProblem}`);
        continue;
      }
      const [commitM, pullsM, headCommit, comparison, timeline] = await Promise.all([
        api(`repos/${repo}/git/commits/${mergeSha}`),
        fetchApiPages(api, `repos/${repo}/commits/${mergeSha}/pulls`, undefined, "number"),
        api(`repos/${repo}/git/commits/${run.head_sha}`),
        api(`repos/${repo}/compare/${run.head_sha}...${mergeSha}`),
        fetchApiPages(api, `repos/${repo}/issues/${pr.number}/timeline`),
      ]);
      const problem = mergedPrRunProblem({
        repo, run, mergeSha, ancestors, commitM, pullsM, pr, headCommit, comparison, timeline, branchPulls, jobs, platform,
      });
      if (problem !== null) {
        console.error(`package-reuse (${kind}): skipping PR run ${run.id}: ${problem}`);
        continue;
      }
      const got = await attemptCandidate(run, {
        workflow: WORKFLOW_META.bundle.file,
        jobName: `${WORKFLOW_META.bundle.jobPrefix}${platform}`,
        sourceSha: mergeSha,
        completedBefore: timestamp(pr.merged_at),
        precheckedJobs: jobs,
      });
      if (got.ok) return got;
      console.error(`package-reuse (${kind}): skipping ${got.why}`);
    } catch (error) {
      console.error(`package-reuse (${kind}): skipping PR run ${run.id}: ${String(error?.message ?? error)}`);
    }
  }

  return { ok: false, why: `no trusted reusable ${kind} binary matched ${ref.slice(0, 7)}` };
}

function readMainAncestors(checkout, ref, env) {
  const mainSha = readGit(["-C", checkout], ["rev-parse", "--verify", "--end-of-options", "refs/remotes/origin/main^{commit}"], env).trim();
  if (!SHA.test(mainSha)) throw new Error("refs/remotes/origin/main is not a commit");
  // Throws if ref is not an ancestor of origin/main.
  readGit(["-C", checkout], ["merge-base", "--is-ancestor", "--end-of-options", ref, mainSha], env);
  const lines = readGit(["-C", checkout], ["rev-list", "--first-parent", "-n", String(ANCESTOR_LIMIT), "--end-of-options", ref], env)
    .trim().split("\n").filter(line => SHA.test(line));
  return new Set(lines);
}

const flag = (args, name) => { const i = args.indexOf(`--${name}`); return i === -1 ? undefined : args[i + 1]; };

async function runCli(args) {
  const command = args[0];
  if (command === "changed") {
    const base = flag(args, "base") ?? "";
    const head = flag(args, "head") ?? "";
    const githubOutput = flag(args, "github-output");
    if (base === "" || head === "") {
      console.error("usage: package-reuse.mjs changed --base <ref> --head <ref> [--github-output <file>]");
      return 2;
    }
    const raw = readGit(["-C", root], ["diff", "--name-only", "--end-of-options", base, head], process.env);
    const files = raw.split("\n").map(line => line.trim()).filter(Boolean);
    const needed = binaryInputsChanged(files);
    const line = `build_binaries=${needed ? "true" : "false"}\n`;
    if (githubOutput !== undefined && githubOutput !== "") writeFileSync(githubOutput, line, { flag: "a" });
    process.stdout.write(line);
    return 0;
  }
  if (command !== "try") {
    console.error("usage: package-reuse.mjs try --repo <owner/name> --ref <sha> --event <name> --platform <p> --tui-bin <dir> --tui-reports <dir> --engine-bin <dir> --engine-reports <dir> [--github-output <file>]");
    return 2;
  }
  const repo = flag(args, "repo") ?? "";
  const ref = flag(args, "ref") ?? "";
  const event = flag(args, "event") ?? "";
  const platform = flag(args, "platform") ?? "";
  const tuiBin = flag(args, "tui-bin");
  const tuiReports = flag(args, "tui-reports");
  const engineBin = flag(args, "engine-bin");
  const engineReports = flag(args, "engine-reports");
  const githubOutput = flag(args, "github-output");
  const writeOutputs = (tuiOk, engineOk) => {
    const lines = `tui_reused=${tuiOk ? "true" : "false"}\nengine_reused=${engineOk ? "true" : "false"}\n`;
    if (githubOutput !== undefined && githubOutput !== "") writeFileSync(githubOutput, lines, { flag: "a" });
    process.stdout.write(lines);
  };
  // Always fail closed (exit 0 with reused=false) on ineligible events, missing params, or transient errors so
  // package-build.yml cleanly falls back to compiling from source.
  if (event !== "push" || !REPO.test(repo) || !SHA.test(ref) || !Object.hasOwn(PLATFORMS, platform)
    || !tuiBin || !tuiReports || !engineBin || !engineReports) {
    console.error(`package-reuse: ineligible (event=${event}, platform=${platform}); building from source`);
    writeOutputs(false, false);
    return 0;
  }
  try {
    const ancestors = readMainAncestors(root, ref, process.env);
    const treeCache = new Map();
    const entriesOf = sha => {
      if (!treeCache.has(sha)) treeCache.set(sha, treeOf(["-C", root], sha, process.env));
      return treeCache.get(sha);
    };
    const fingerprintOfCommit = (sha, kind) => {
      try { return inputFingerprint(entriesOf(sha), kind); } catch { return null; }
    };
    const tuiFp = fingerprintOfCommit(ref, "tui");
    const engineFp = fingerprintOfCommit(ref, "engine");
    const apiCache = new Map();
    const memoApi = path => {
      let pending = apiCache.get(path);
      if (pending === undefined) {
        pending = fetchApiJson(path);
        apiCache.set(path, pending);
      }
      return pending;
    };
    const [publishBody, bundleBody] = await Promise.all([
      memoApi(`repos/${repo}/actions/workflows/${WORKFLOW_META.publish.apiPath}/runs?status=success&per_page=20`),
      memoApi(`repos/${repo}/actions/workflows/${WORKFLOW_META.bundle.apiPath}/runs?status=success&per_page=30`),
    ]);
    const publishRuns = Array.isArray(publishBody?.workflow_runs) ? publishBody.workflow_runs : [];
    const bundleRuns = Array.isArray(bundleBody?.workflow_runs) ? bundleBody.workflow_runs : [];

    const [tuiRes, engineRes] = await Promise.all([
      tuiFp === null
        ? Promise.resolve({ ok: false, why: "could not fingerprint tui inputs" })
        : tryReuseKind({
            kind: "tui", platform, repo, ref, ancestors, wantedFingerprint: tuiFp, fingerprintOfCommit,
            publishRuns, bundleRuns, outBinDir: resolve(tuiBin), outReportsDir: resolve(tuiReports), api: memoApi,
          }),
      engineFp === null
        ? Promise.resolve({ ok: false, why: "could not fingerprint engine inputs" })
        : tryReuseKind({
            kind: "engine", platform, repo, ref, ancestors, wantedFingerprint: engineFp, fingerprintOfCommit,
            publishRuns, bundleRuns, outBinDir: resolve(engineBin), outReportsDir: resolve(engineReports), api: memoApi,
          }),
    ]);
    console.error(tuiRes.ok
      ? `package-reuse (tui): reused ${platform} from ${tuiRes.workflow} run ${tuiRes.runId} (${tuiRes.sha.slice(0, 7)}, sha256 ${tuiRes.report.sha256.slice(0, 12)}…)`
      : `package-reuse (tui): building from source (${tuiRes.why})`);
    console.error(engineRes.ok
      ? `package-reuse (engine): reused ${platform} from ${engineRes.workflow} run ${engineRes.runId} (${engineRes.sha.slice(0, 7)}, sha256 ${engineRes.report.sha256.slice(0, 12)}…)`
      : `package-reuse (engine): building from source (${engineRes.why})`);

    writeOutputs(tuiRes.ok, engineRes.ok);
    return 0;
  } catch (error) {
    console.error(`package-reuse: falling back to source build (${String(error?.message ?? error)})`);
    writeOutputs(false, false);
    return 0;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await runCli(process.argv.slice(2)));
}
