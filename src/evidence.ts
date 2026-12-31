/**
 * Evidence: what actually happened, captured by the machine (§4, §7).
 *
 * The agent does not choose what counts as evidence — a diff the agent could
 * fabricate is a screenshot of a different crime scene. At park time the
 * builder captures the working state itself, relative to the base revision
 * stamped before the agent spent anything, and records how each capture was
 * made, whether it is complete, and what it hashes to. A truncated capture
 * says truncated; a failed capture stores the failure. Presenting either as
 * the whole story is the one dishonesty this module exists to rule out.
 *
 * Files live under the evidence root — outside every worktree, so an agent
 * cannot pre-write them — created exclusively (`wx`) with mode 0600. The
 * store holds keys relative to that root, never absolute paths.
 */

import { createdInSave, makeSaveFolder } from "./save-files.js";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { basename, join, sep } from "node:path";
import { allRedacted, type Held, type Hidden, isPlaceholderSecret, keyPlaces, matchesOf, scanForSecrets, type SecretHit, SECRET_PATTERNS, without, withoutKeys } from "./secret-shapes.js";
import { agentFileWithoutKeys, type Answer, answerOf, asAnswer, keepsItsLines } from "./structured-json.js";
import { hideKeyFiles, keyBodyReplacement, legacyKeyLine, patchLines, previouslyMasked, privateKeyIn } from "./diff-keys.js";
import { namedPath } from "./names.js";
import { HANDOFF_PAYLOAD_CAP, type HandoffRunNotes, LIMITS } from "./decision.js";
import { REVISION_LIMITS } from "./plan.js";
import { TEXT_LIMITS } from "./text-limits.js";
import { parseReport, REPORT_LIMITS, type ParsedReport, type ReportImage } from "./scout-report.js";
import { parseProof, PROOF_LIMITS, type ParsedProof } from "./proof.js";
import { HANDOFF_VERSION, readHandoffArtifact, type HandoffArtifact } from "./contracts/handoff.js";
import type { DiffStat, DiffStatFile } from "./contracts/diff-stat.js";

export type { HandoffArtifact } from "./contracts/handoff.js";
import type { Artifact, Store } from "./store.js";
import type { ExecResult } from "./exec.js";
import { encodeBaseTreeSnapshot, parseBaseTreeSnapshot, type BaseTreeEntry } from "./peek.js";
import { noLazyFetch } from "./teardown-git.js";

/** The park mailbox pattern. Each run's actual name carries a nonce; see `mailboxName`. */
export const MAILBOX_PREFIX = "STANDING-ORDERS-PARK-";
/** The terminal handoff: how every non-parking attempt says how it ended. */
export const HANDOFF_PREFIX = "STANDING-ORDERS-DONE-";
/** The planner's terminal handoff: the proposed scope and the plan document. */
export const PLAN_PREFIX = "STANDING-ORDERS-PLAN-";
/** The reviewer's former comment mailbox (v29–evidence-review-v1): the
 * reviewer now replies in its final message and writes nothing, but the
 * pattern stays recognized so a sweep still cleans up a stray file this
 * name left by an older build. */
export const REVIEW_PREFIX = "STANDING-ORDERS-REVIEW-";
/** The scout's terminal handoff (v34): the report, its only deliverable. */
export const REPORT_PREFIX = "STANDING-ORDERS-REPORT-";
/** The build's proof manifest (Priority 2): optional, and read only after
 * the handoff — a completed attempt's proof, never a parking or failure
 * artifact. */
export const PROOF_PREFIX = "STANDING-ORDERS-PROOF-";
export const RUBRIC_PREFIX = "STANDING-ORDERS-RUBRIC-";
/** The running build's atomic milestone checkpoint (adaptive execution
 * plans): overwritten in place — a temp name, then a rename — rather than
 * created once and unlinked, since progress is reported many times across
 * one attempt. Read, never consumed, by the pulse and by settlement. */
export const PROGRESS_PREFIX = "STANDING-ORDERS-PROGRESS-";
/** The running build's bounded, evidence-linked plan-revision proposal
 * (adaptive execution plans): a terminal file like park or proof, written
 * at most once, read once at settlement. */
export const PROPOSAL_PREFIX = "STANDING-ORDERS-PROPOSAL-";
/** The running build's steering mailbox: a FOLDER, not a file. The pulse
 * writes each operator note into it as NNN.json (a temp name, then a
 * rename); the agent acknowledges a note by moving it into `handled/`. */
export const STEER_PREFIX = "STANDING-ORDERS-STEER-";
/** The running build's status file (Agents board): JSON lines the agent appends
 * (working, needs-decision, blocked, done), read forward by the pulse. */
export const STATUS_PREFIX = "STANDING-ORDERS-STATUS-";
export const MAILBOX_SUFFIX = ".json";
/** v105: left in a run's evidence folder when the retention setting removed its files (retention.ts). */
export const RETENTION_NOTE = "REMOVED-BY-RETENTION";

/** Bounds on a claimed screenshot file's own bytes — independent of the
 * proof manifest's byte cap, since these are binary images, not JSON. */
export const SCREENSHOT_BYTE_CAP = 5 * 1024 * 1024;

/** Check evidence lives in the run's evidence, never on the branch: images a
 * build adds under this folder are left out of its commit. */
export const WORKTREE_EVIDENCE_DIR = "evidence/";
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|bmp|ico|tiff?|avif|heic)$/i;
const BINARY_PATH = /\.(?:pdf|zip|gz|tgz|tar|7z|woff2?|ttf|otf|eot|mp4|mov|webm|mp3|wav|sqlite3?|db|wasm|bin|jar|exe|dll|so|dylib)$/i;
export function isImagePath(path: string): boolean { return IMAGE_PATH.test(path); }
/** Images and other files that are never read as text, judged by name alone. */
export function isBinaryAssetPath(path: string): boolean { return IMAGE_PATH.test(path) || BINARY_PATH.test(path); }

/** Bytes each kind may store. Originals can be any size; the record says what was cut. */
/** Bound one captured stream to `cap` bytes keeping its beginning and, mostly,
 * its end: a test runner's summary and failure list come last, and that is
 * what a reviewer or a repair needs to read. */
export const SHORTENED_MARKER = "\n… output shortened; ending follows …\n";
export function boundStreamHeadTail(value: string, cap: number, headShare = 0.2): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= cap) return value;
  const marker = Buffer.from(SHORTENED_MARKER, "utf8");
  // A cut inside a multi-byte character decodes as U+FFFD (three bytes);
  // leave room for one at each edge so the result never exceeds the cap.
  const room = Math.max(0, cap - marker.length - 8);
  const head = Math.floor(room * headShare);
  const tail = room - head;
  return Buffer.concat([bytes.subarray(0, head), marker, bytes.subarray(bytes.length - tail)]).toString("utf8");
}

export const EVIDENCE_CAPS: Record<Artifact["kind"], number> = {
  diff: 256 * 1024,
  status: 64 * 1024,
  "park-payload": LIMITS.payload,
  plan: TEXT_LIMITS.planDocumentBytes,
  "terminal-diff": 256 * 1024,
  "diff-stat": 32 * 1024,
  // The enveloped base snapshot (live peek): 20k entries of path+sha+size.
  "base-tree": 4 * 1024 * 1024,
  handoff: 32 * 1024,
  "revision-brief": 64 * 1024,
  report: REPORT_LIMITS.payload,
  proof: PROOF_LIMITS.payload,
  // Six bounded streams (three attempts × stdout/stderr) plus the summary.
  "check-log": 160 * 1024,
  screenshot: SCREENSHOT_BYTE_CAP,
  "structured-output": 64 * 1024,
  // The planner's recorded source is bounded BEFORE it is written (the
  // planner-source cap IS this value), so a stored record is never a
  // truncated one: what the record holds is exactly what the planner read.
  "plan-contract": 128 * 1024,
  // The inherited review-context inventory (v51): structured JSON that is
  // never byte-truncated — the capture sheds whole items against its own
  // aggregate content limit (REVIEW_CONTEXT_LIMITS) and this cap only has
  // to hold the JSON-escaped form of that bounded content plus provenance.
  "review-context": 200 * 1024 * 1024,
};

/**
 * The bound a writer may seal a kind at with storeEvidence's `cap`, above its default: a release check's sealed report and
 * inventory (check-report.ts CHECK_ARTIFACT_CAP, 256 KiB). Readers accept exactly what writers may seal: 0.9.77 sealed
 * reports up to 256 KiB but read structured output back only to 64 KiB, so every full report over that (~85 KiB for a
 * 585-file suite) read as "no longer verifies" and the release's check as unavailable.
 */
export const SEALED_EVIDENCE_CAPS: Partial<Record<Artifact["kind"], number>> = { "structured-output": 256 * 1024 };

/** The most a stored artifact of this kind may hold: its default cap, or the larger bound a sealed payload may use. */
export function evidenceReadCap(kind: Artifact["kind"]): number {
  return Math.max(EVIDENCE_CAPS[kind], SEALED_EVIDENCE_CAPS[kind] ?? 0);
}

export function evidenceRoot(home: string): string {
  // Same continuity rule as the database: evidence recorded under an older
  // name keeps verifying until a new-name root exists.
  return namedPath(home, ["evidence"], { dot: true });
}

/**
 * Unpredictable per attempt, so nothing on disk before this build can already
 * be the mailbox: a stale file, however it got there, simply has the wrong
 * name. The agent learns the name from its brief and nowhere else.
 */
export function mailboxName(): string {
  return `${MAILBOX_PREFIX}${randomBytes(8).toString("hex")}${MAILBOX_SUFFIX}`;
}

/** Another of the same attempt's files: its own prefix on the nonce the attempt already has, so the brief needs to say only
 * the one the agent writes. For files that exist only once the attempt has ended: a name on disk earlier would give the
 * others away, so those (the criteria, a progress file, the live log, the notes folder) each have a nonce of their own. */
export function sameAttempt(name: string, prefix: string): string {
  const nonce = /([0-9a-f]{16})\.jsonl?$/.exec(name)?.[1];
  if (nonce === undefined) throw new Error("An attempt's file has no nonce to share.");
  return `${prefix}${nonce}${MAILBOX_SUFFIX}`;
}

/** Every protocol file the sweep must never let an old attempt leave behind.
 * The pre-rename NIGHTORDERS- prefix stays recognized here — a worktree cut
 * down before 2026-08-13 may still hold one, and cleanup has no vintage. */
export function looksLikeProtocolFile(name: string): boolean {
  if (looksLikeSteerFolder(name) || looksLikeStatusFile(name)) return true;
  return (
    (name.startsWith(MAILBOX_PREFIX) ||
      name.startsWith(HANDOFF_PREFIX) ||
      name.startsWith(PLAN_PREFIX) ||
      name.startsWith(REVIEW_PREFIX) ||
      name.startsWith(REPORT_PREFIX) ||
      name.startsWith(PROOF_PREFIX) ||
      name.startsWith(RUBRIC_PREFIX) ||
      name === "STANDING-ORDERS-OBSERVATIONS.json" ||
      name.startsWith(PROGRESS_PREFIX) ||
      name.startsWith(PROPOSAL_PREFIX) ||
      name.startsWith("NIGHTORDERS-")) &&
    name.endsWith(MAILBOX_SUFFIX)
  );
}

/** A steering mailbox folder, or anything in it, as a directory listing or
 * `git status` names it: an untracked folder is reported with a trailing
 * slash, or file by file where a repository shows every untracked file. */
export function looksLikeSteerFolder(name: string): boolean {
  return /^STANDING-ORDERS-STEER-[0-9a-f]{16}(?:\/.*)?$/.test(name);
}

/** An agent status file (Agents board), by its exact nonce-shaped name. */
export function looksLikeStatusFile(name: string): boolean {
  return /^STANDING-ORDERS-STATUS-[0-9a-f]{16}\.jsonl$/.test(name);
}

export function rubricFileName(): string {
  return `${RUBRIC_PREFIX}${randomBytes(8).toString("hex")}${MAILBOX_SUFFIX}`;
}

export function progressFileName(): string {
  return `${PROGRESS_PREFIX}${randomBytes(8).toString("hex")}${MAILBOX_SUFFIX}`;
}

export function statusFileName(): string {
  return `${STATUS_PREFIX}${randomBytes(8).toString("hex")}.jsonl`;
}

export function steerFolderName(): string {
  return `${STEER_PREFIX}${randomBytes(8).toString("hex")}`;
}

export function planFileName(): string {
  return `${PLAN_PREFIX}${randomBytes(8).toString("hex")}${MAILBOX_SUFFIX}`;
}

export function reportFileName(): string {
  return `${REPORT_PREFIX}${randomBytes(8).toString("hex")}${MAILBOX_SUFFIX}`;
}

/**
 * Read a mailbox without following anything: the path must be a regular file,
 * opened O_NOFOLLOW and measured through its own descriptor — an agent that
 * made the pathname a symlink or FIFO gets a refusal, not a runner reading an
 * unrelated local file into web-visible evidence.
 */
export function readMailbox(
  path: string,
  cap: number = LIMITS.payload,
):
  | { ok: true; raw: Buffer }
  | { ok: false; problem: string; missing: boolean; raw?: Buffer; bytesOriginal?: number } {
  let fd: number;
  try {
    // O_NONBLOCK matters before the type check: opening a FIFO read-only can
    // otherwise wait forever for a writer, outside every provider timeout.
    // Once the descriptor is open we still accept regular files only.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      missing: code === "ENOENT",
      problem:
        code === "ELOOP"
          ? "the mailbox is a symlink, which is not a park — it is a pointer at somebody else's file"
          : `cannot open the mailbox: ${code ?? String(error)}`,
    };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, missing: false, problem: "the mailbox is not a regular file" };
    }
    if (stat.size > cap) {
      // Oversize is invalid protocol, but it is still emitted evidence.
      // Capture only the bounded prefix from this already no-follow-opened
      // descriptor and carry the exact observed size so callers can retain
      // an honest, capped artifact without allocating attacker-sized input.
      const prefix = Buffer.alloc(cap);
      let offset = 0;
      while (offset < prefix.length) {
        const read = readSync(fd, prefix, offset, prefix.length - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      return {
        ok: false,
        missing: false,
        problem: cap === LIMITS.payload && basename(path).startsWith(HANDOFF_PREFIX)
          ? `The result file is over ${cap} bytes. Use at most ${HANDOFF_PAYLOAD_CAP} bytes for a terminal handoff, ${REVISION_LIMITS.payload} for plan-revision or ${cap} for needs-decision.`
          : `the mailbox is over ${cap} bytes`,
        raw: prefix.subarray(0, offset),
        bytesOriginal: Number(stat.size),
      };
    }
    const buffer = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buffer.length) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { ok: true, raw: buffer.subarray(0, offset) };
  } finally {
    closeSync(fd);
  }
}

/** A scout's report as a surface reads it (mate arc §10): the newest
 * scout run's artifact, VERIFIED before a byte is parsed, then parsed with
 * the same 422 rule that admitted it. null = no report; a problem names
 * why an existing artifact cannot be shown rather than showing nothing. */
export type ReportView =
  | { ok: true; run: number; report: ParsedReport; shots: ReportShot[] }
  | { ok: false; run: number; problem: string };

/** A report's screenshot as a page shows it: its stored evidence, or why it can't be shown. The bytes are
 * verified again whenever the image itself is served. */
export type ReportShot = { file: string; caption: string; url: string; artifactId: number | null; problem: string | null };

/** Each image a report names, matched to the screenshot evidence its own run stored with the same sha256. */
export function reportShotsOf(artifacts: readonly Artifact[], root: string, run: number, images: readonly ReportImage[]): ReportShot[] {
  const pruned = existsSync(join(root, String(run), RETENTION_NOTE));
  return images.map(image => {
    const stored = artifacts.find(one => one.id === image.artifact && one.run === run && one.kind === "screenshot" && one.sha256 === image.sha256);
    const problem = pruned ? "removed by the retention setting" : stored === undefined ? "the saved screenshot is missing" : null;
    return { file: image.file, caption: image.caption, url: image.url, artifactId: problem === null ? stored!.id : null, problem };
  });
}

export function readVerifiedReport(store: Store, root: string, taskRef: number): ReportView | null {
  const artifact = store.latestReportArtifact(taskRef);
  if (artifact === null) return null;
  let verified: ReturnType<typeof readVerifiedArtifact>;
  try {
    verified = readVerifiedArtifact(root, artifact);
  } catch {
    return { ok: false, run: artifact.run, problem: "the report file could not be read" };
  }
  if (!verified.ok) return { ok: false, run: artifact.run, problem: `the report does not verify (${verified.problem})` };
  const parsed = parseReport(verified.content.toString("utf8"), { stored: true });
  if (!parsed.ok) return { ok: false, run: artifact.run, problem: "the stored report is not a report this build can read" };
  return { ok: true, run: artifact.run, report: parsed.report, shots: reportShotsOf(store.artifactsFor(artifact.run), root, artifact.run, parsed.report.images) };
}

/** A build's proof, read the same verified way as a scout's report — but
 * keyed by RUN, not task: unlike a scout's report (the task's one rolling
 * deliverable), a proof belongs to the one attempt whose page is showing
 * it. null = no proof artifact for this run; a problem names why an
 * existing one cannot be shown. */
export type ProofView =
  | { ok: true; run: number; proof: ParsedProof }
  | { ok: false; run: number; problem: string };

/** Verifies this run's proof bytes and format. A handoff that relies on a
 * revision's ancestors must also recheck its saved review-context custody. */
export function readVerifiedProofForRun(store: Store, root: string, runId: number): ProofView | null {
  const artifact = store.artifactsFor(runId).find(one => one.kind === "proof") ?? null;
  if (artifact === null) return null;
  let verified: ReturnType<typeof readVerifiedArtifact>;
  try {
    verified = readVerifiedArtifact(root, artifact);
  } catch {
    return { ok: false, run: runId, problem: "the proof file could not be read" };
  }
  if (!verified.ok) return { ok: false, run: runId, problem: `the proof does not verify (${verified.problem})` };
  const parsed = parseProof(verified.content.toString("utf8"));
  if (!parsed.ok) return { ok: false, run: runId, problem: "the stored proof is not a proof this build can read" };
  return { ok: true, run: runId, proof: parsed.proof };
}

/**
 * The PNG and JPEG magic bytes — the only two formats a screenshot may
 * claim to be (scope: "no arbitrary binary evidence beyond bounded
 * PNG/JPEG screenshots"). Sniffed from the bytes themselves, never from a
 * claimed extension: an extension is a string an agent chose, a signature
 * is not.
 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

export function sniffImageKind(bytes: Buffer): "png" | "jpeg" | null {
  if (bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return "png";
  if (bytes.length >= JPEG_SIGNATURE.length && bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) return "jpeg";
  return null;
}

/** Whether bytes claimed as a screenshot actually are a bounded PNG or
 * JPEG — the one check standing between a claimed path and stored,
 * immutable image evidence. */
export function validateScreenshotBytes(bytes: Buffer): { ok: true; kind: "png" | "jpeg" } | { ok: false; problem: string } {
  if (bytes.length === 0) return { ok: false, problem: "the file is empty" };
  if (bytes.length > SCREENSHOT_BYTE_CAP) {
    return { ok: false, problem: `the file is over ${SCREENSHOT_BYTE_CAP} bytes` };
  }
  const kind = sniffImageKind(bytes);
  if (kind === null) return { ok: false, problem: "the file is not a PNG or JPEG (checked by signature, not extension)" };
  return { ok: true, kind };
}

/**
 * Pixel dimensions read straight from the format's own header — never
 * decoded, never trusting a claimed size (v39, screenshot evidence:
 * "meaningful byte size and at least 320 by 200 dimensions"). `null` when
 * the bytes are a valid signature but the header could not be read (a
 * genuinely corrupt or truncated file) — the caller treats that the same
 * as failing the size floor, never as passing it.
 *
 * PNG: the IHDR chunk is fixed at bytes 8-25 for every valid PNG — width
 * and height are the two big-endian uint32s right after it starts.
 *
 * JPEG: scan markers from byte 2. Every marker except the two without a
 * payload (SOI 0xD8, EOI 0xD9) and the RST markers (0xD0-0xD7) carries a
 * two-byte big-endian length; the SOF markers (0xC0-0xCF, excluding the
 * DHT/JPG/DAC markers 0xC4/0xC8/0xCC, which share the range but are not
 * frame headers) hold precision(1) + height(2) + width(2) right after
 * that length field.
 */
export function imageDimensions(bytes: Buffer, kind: "png" | "jpeg"): { width: number; height: number } | null {
  if (kind === "png") {
    if (bytes.length < 26) return null;
    // Bytes 12-15 must literally spell IHDR, or this is not a PNG this
    // reader understands well enough to trust the offsets that follow.
    if (bytes.toString("ascii", 12, 16) !== "IHDR") return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
  }
  // JPEG: walk markers looking for a Start Of Frame.
  let offset = 2;
  const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null; // not a marker boundary — malformed
    let marker = bytes[offset + 1] as number;
    offset += 2;
    // Fill bytes (0xFF padding) between markers.
    while (marker === 0xff && offset < bytes.length) {
      marker = bytes[offset] as number;
      offset += 1;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue; // no payload
    if (offset + 1 >= bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    if (SOF_MARKERS.has(marker)) {
      if (offset + 7 >= bytes.length) return null;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width <= 0 || height <= 0) return null;
      return { width, height };
    }
    if (marker === 0xda) return null; // Start Of Scan — image data follows, no SOF was found first
    offset += length;
  }
  return null;
}

/** Bytes an agent wrote, as they are kept: the same bytes when no key is in them. */
function withoutKeysIn(content: Buffer, clean: (text: string) => string): Buffer {
  const text = content.toString("utf8"), kept = clean(text);
  return kept === text ? content : Buffer.from(kept, "utf8");
}

/**
 * Write one evidence file and record it. The row is written through the
 * store the caller passed — inside whatever transaction the caller holds.
 */
export function storeEvidence(
  store: Store,
  root: string,
  runId: number,
  kind: Artifact["kind"],
  name: string,
  content: Buffer,
  capture: string,
  now: Date,
  options: { redacted?: boolean; captureStatus?: "ok" | "failed"; sourceBytesOriginal?: number; cap?: number; held?: Held } = {},
): number {
  const beforeMasking = content.length;
  // What an agent handed in is checked last here, on exactly the bytes about to be saved.
  if (kind === "park-payload" || kind === "proof" || kind === "handoff" || kind === "plan") content = withoutKeysIn(content, kind === "plan" ? withoutKeys : text => agentFileWithoutKeys(answerOf(text, options.held)).text);
  if (kind === "terminal-diff" || kind === "diff") {
    const raw = content.toString("utf8");
    const safe = savedPatch(raw);
    if (safe !== raw) {
      content = Buffer.from(safe, "utf8");
      // A lone base64 fixture warrants display masking, not a publication hold.
      if (privateKeyIn(raw) || legacyKeyLine(raw) || keyBodyReplacement(raw) || scanPatchForSecrets(raw).length > 0) {
        options = { ...options, redacted: true };
      }
    }
  }
  // `cap`: a sealed structured payload with its own documented bound (a release check's report: 256 KiB), never above what
  // a reader of this kind accepts (evidenceReadCap): a record written larger would never verify again.
  const cap = options.cap === undefined ? EVIDENCE_CAPS[kind] : Math.min(options.cap, evidenceReadCap(kind));
  const stored = content.subarray(0, cap);
  // Some callers that deliberately summarize/bound a source before storage
  // may still report its true original size. This keeps `truncated` honest
  // even when the already-bounded representation fits beneath this layer's
  // cap (for example a three-attempt verification log).
  const bytesOriginal = Math.max(content.length, options.sourceBytesOriginal ?? content.length);
  const key = writeEvidenceFile(root, runId, name, stored);
  return store.saveArtifact(
    {
      run: runId,
      kind,
      key,
      // Masking can shrink a complete diff. Retain its original size for review limits.
      bytesOriginal: Math.max(beforeMasking, bytesOriginal),
      bytesStored: stored.length,
      truncated: bytesOriginal > stored.length,
      sha256: createHash("sha256").update(stored).digest("hex"),
      capture,
      ...(options.redacted === true ? { redacted: true } : {}),
      ...(options.captureStatus === undefined ? {} : { captureStatus: options.captureStatus }),
    },
    now,
  );
}

/**
 * Read an artifact's bytes back, believing nothing until it is proved on the
 * descriptor actually read (§7's honesty, applied to serving). The record's
 * key must be a normalized relative path; the resolved path must live under
 * the root; the open refuses symlinks; the size and hash checks run against
 * the same descriptor the bytes come from — so a pathname swapped between a
 * check and the read buys an attacker nothing. Only a buffer whose SHA-256
 * matches the row is ever returned: unverified bytes never leave this
 * function, which is what lets a caller stream with a clear conscience.
 * Success proves stored-byte integrity only. Callers must independently
 * decide whether a shortened representation or failed capture is usable;
 * a verified failure log is still a failure, not successful evidence.
 */
// Recovery uses this read boundary for retained receipts and handoffs: inspecting
// bytes must never reseal a missing artifact or turn a saved failure into a pass.
export function readVerifiedArtifact(
  root: string,
  artifact: Artifact,
): { ok: true; content: Buffer } | { ok: false; problem: string } {
  return withArtifactFile(root, artifact, (fd, stat, memoKey) => {
    // Only inside a display read (forDisplay): bytes proved by an earlier read of this same file (same artifact row,
    // device, inode, size, mtime and ctime on the descriptor just opened, after every path check above) are handed out
    // again as a copy, not re-read and hashed. A rewrite of the same size within the timestamps' granularity would go
    // unseen, so nothing that decides (approval, acceptance, release, publication, a gating check) ever takes this path.
    const identity = fileIdentity(artifact, stat), kept = VERIFIED_BYTES.get(memoKey);
    if (displayReads > 0 && kept !== undefined && kept.identity === identity && VERIFIED_FILES.get(memoKey) === identity) return { ok: true, content: Buffer.from(kept.content) };
    const read = readAndHash(fd, stat, memoKey, artifact);
    if (read.ok) keepBytes(memoKey, identity, read.content);
    return read;
  });
}

// A transfer keeps only verified originals. Reopen each time so removal, replacement or a new record invalidates it.
const transfers = new Map<string, { identity: string; bytes: Buffer }>();
export function screenshotBytes(root: string, artifact: Artifact, start = 0, length = SCREENSHOT_BYTE_CAP): { ok: true; content: Buffer; mime: string } | { ok: false; problem: string } {
  if (artifact.kind !== "screenshot" || artifact.bytesStored > SCREENSHOT_BYTE_CAP) return { ok: false, problem: "Not a screenshot" };
  return withArtifactFile(root, artifact, (fd, stat, key) => {
    const identity = fileIdentity(artifact, stat);
    let entry = transfers.get(key);
    if (entry?.identity !== identity || VERIFIED_FILES.get(key) !== identity) {
      const read = readAndHash(fd, stat, key, artifact);
      if (!read.ok || !validateScreenshotBytes(read.content).ok) return { ok: false, problem: "Screenshot unavailable" };
      entry = { identity, bytes: read.content };
    }
    transfers.delete(key);
    transfers.set(key, entry);
    if (transfers.size > 4) transfers.delete(transfers.keys().next().value!);
    return { ok: true, content: Buffer.from(entry.bytes.subarray(start, start + length)), mime: entry.bytes[0] === 0xff ? "image/jpeg" : "image/png" };
  });
}

/** Verify the original bytes first. Older patches may still contain key bodies. Never use
 * the display copy for a digest, custody check or approval. */
export function readDisplayArtifact(root: string, artifact: Artifact): ReturnType<typeof readVerifiedArtifact> | { ok: false; withheld: true; problem: string } {
  const read = readVerifiedArtifact(root, artifact);
  if (!read.ok) return read;
  if (artifact.kind === "review-context") {
    // Full-file items are individually hashed. Withhold a sensitive legacy download intact.
    try {
      const { items } = JSON.parse(read.content.toString("utf8")) as { items: { content: string }[] };
      if (items.some(item => privateKeyIn(item.content) || legacyKeyLine(item.content))) return { ok: false, withheld: true, problem: "This evidence may contain a private key." };
    } catch { return { ok: false, withheld: true, problem: "This review context could not be read." }; }
    return read;
  }
  if (artifact.kind !== "terminal-diff" && artifact.kind !== "diff") return read;
  const raw = read.content.toString("utf8");
  if (artifact.redacted && artifact.capture.startsWith("review-part-")) {
    return { ok: false, withheld: true, problem: "This review includes a file that may contain a private key." };
  }
  const safe = savedPatch(raw);
  return safe === raw ? read : { ok: true, content: Buffer.from(safe, "utf8") };
}

/** Display reads in progress (forDisplay): only they may be answered from VERIFIED_BYTES. */
let displayReads = 0;
/**
 * Run `read` as a display read: what it shows a person (a list row's checks, a status line) and decides nothing. Inside
 * it, readVerifiedArtifact may hand out bytes it proved earlier while the file's identity is unchanged. Everything
 * outside (the default) reads and hashes the file every time. Synchronous work only: anything after an await reads and
 * hashes.
 */
export function forDisplay<T>(read: () => T): T {
  displayReads++;
  try { return read(); } finally { displayReads--; }
}

/** Bytes of files proved by a read, by artifact and resolved path, with the file identity they were proved for. A copy is
 * kept and a copy handed out, so no caller can change another's bytes. Bounded by count and total bytes, oldest
 * forgotten first, and forgotten with their proof (VERIFIED_FILES); an empty file or a failed read is never kept. */
const VERIFIED_BYTES = new Map<string, { identity: string; content: Buffer }>();
const VERIFIED_BYTES_LIMIT = 16 * 1024 * 1024;
const VERIFIED_BYTES_ENTRY_MAX = 1024 * 1024;
const VERIFIED_BYTES_COUNT = 2_048;
let verifiedBytesHeld = 0, hashedSoFar = 0, openedSoFar = 0;
/** TESTS ONLY: what is kept, open attempts and files read and hashed. */
export function verifiedBytesForTests(): { entries: number; bytes: number; empty: number; hashed: number; opened: number } {
  return { entries: VERIFIED_BYTES.size, bytes: verifiedBytesHeld, empty: [...VERIFIED_BYTES.values()].filter(one => one.content.length === 0).length, hashed: hashedSoFar, opened: openedSoFar };
}
function forgetBytes(memoKey: string): void {
  const kept = VERIFIED_BYTES.get(memoKey);
  if (kept === undefined) return;
  verifiedBytesHeld -= kept.content.length;
  VERIFIED_BYTES.delete(memoKey);
}
function keepBytes(memoKey: string, identity: string, content: Buffer): void {
  if (content.length === 0 || content.length > VERIFIED_BYTES_ENTRY_MAX) return;
  while (VERIFIED_BYTES.size > 0 && (VERIFIED_BYTES.size >= VERIFIED_BYTES_COUNT || verifiedBytesHeld + content.length > VERIFIED_BYTES_LIMIT)) forgetBytes(VERIFIED_BYTES.keys().next().value!);
  VERIFIED_BYTES.set(memoKey, { identity, content: Buffer.from(content) });
  verifiedBytesHeld += content.length;
}

/**
 * Whether an artifact's bytes still verify, without returning them. Status
 * sweeps ask this of every artifact of every run, so a file proved earlier and
 * not touched since (same artifact row, device, inode, size, mtime and ctime
 * on the descriptor just opened) costs an fstat, not a re-read and SHA-256.
 * Every path check still runs on each call; a changed or new file is hashed.
 */
export function verifyArtifact(root: string, artifact: Artifact): { ok: true } | { ok: false; problem: string } {
  return withArtifactFile(root, artifact, (fd, stat, memoKey) => {
    if (VERIFIED_FILES.get(memoKey) === fileIdentity(artifact, stat)) return { ok: true };
    const read = readAndHash(fd, stat, memoKey, artifact);
    return read.ok ? { ok: true } : read;
  });
}

/** Files proved by an earlier read, keyed by artifact and resolved path. Bounded; the oldest proof is forgotten first. */
const VERIFIED_FILES = new Map<string, string>();
const VERIFIED_FILES_LIMIT = 20_000;
const fileIdentity = (artifact: Artifact, stat: BigIntStats): string =>
  [artifact.sha256, artifact.bytesStored, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");

/** The checks both readers share, on the descriptor `use` then reads. */
function withArtifactFile<T extends { ok: boolean }>(
  root: string,
  artifact: Artifact,
  use: (fd: number, stat: BigIntStats, memoKey: string, artifact: Artifact) => T | { ok: false; problem: string },
): T | { ok: false; problem: string } {
  const segments = artifact.key.split("/");
  const wellFormed =
    segments.length > 0 &&
    segments.every(
      segment =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== ".." &&
        !segment.includes("\\") &&
        !/[\u0000-\u001f\u007f:]/.test(segment),
    );
  if (!wellFormed) return { ok: false, problem: "the key is not a normalized relative path" };

  const cap = evidenceReadCap(artifact.kind);
  if (artifact.bytesStored > cap) {
    return { ok: false, problem: "the record claims more bytes than its kind may store" };
  }

  let resolved: string;
  try {
    resolved = realpathSync(join(root, ...segments));
    const rootReal = realpathSync(root);
    if (!resolved.startsWith(rootReal + sep)) {
      return { ok: false, problem: "the file resolves outside the evidence root" };
    }
  } catch {
    if (existsSync(join(root, segments[0]!, RETENTION_NOTE))) return { ok: false, problem: "the file was removed by the retention setting" };
    return { ok: false, problem: "the file is gone or unresolvable" };
  }

  let fd: number;
  try {
    openedSoFar++;
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return { ok: false, problem: "cannot open the file without following a link" };
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return { ok: false, problem: "not a regular file" };
    if (Number(stat.size) !== artifact.bytesStored) {
      return { ok: false, problem: "the file's size no longer matches its record" };
    }
    return use(fd, stat, `${artifact.id}\0${resolved}`, artifact);
  } finally {
    closeSync(fd);
  }
}

/** Read the whole file from the open descriptor; only bytes matching the row's SHA-256 leave, and only they are remembered as proved. */
function readAndHash(fd: number, stat: BigIntStats, memoKey: string, artifact: Artifact): { ok: true; content: Buffer } | { ok: false; problem: string } {
  VERIFIED_FILES.delete(memoKey);
  forgetBytes(memoKey);
  hashedSoFar++;
  const buffer = Buffer.alloc(artifact.bytesStored);
  let offset = 0;
  while (offset < buffer.length) {
    const read = readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (read <= 0) break;
    offset += read;
  }
  if (offset !== buffer.length) return { ok: false, problem: "the file ended early" };
  const digest = createHash("sha256").update(buffer).digest("hex");
  if (digest !== artifact.sha256) {
    return { ok: false, problem: "the file no longer hashes to its record" };
  }
  if (VERIFIED_FILES.size >= VERIFIED_FILES_LIMIT) {
    const oldest = VERIFIED_FILES.keys().next().value!;
    VERIFIED_FILES.delete(oldest);
    forgetBytes(oldest);
  }
  VERIFIED_FILES.set(memoKey, fileIdentity(artifact, stat));
  return { ok: true, content: buffer };
}

/** The file alone, no row — quarantines use this; they belong to no live run. */
export function writeEvidenceFile(root: string, runId: number, name: string, content: Buffer): string {
  const dir = join(root, String(runId));
  makeSaveFolder(dir);
  const path = join(dir, name);
  const fd = openSync(path, "wx", 0o600);
  try {
    createdInSave(path, fd);
    writeFileSync(fd, content);
  } finally { closeSync(fd); }
  return `${runId}/${name}`;
}

/**
 * Sweep every park-shaped file out of a worktree before the agent runs.
 *
 * A mailbox left by a cut-down attempt is never ingested as a decision — the
 * lease that could have vouched for it is gone — but its bytes may still say
 * what the agent meant, so what can be read safely is kept under quarantine
 * in the current run's evidence directory. What cannot be read safely (a
 * symlink, a FIFO, something oversized) is removed unread.
 */
export function quarantineMailboxes(
  worktree: string,
  root: string | null,
  runId: number | null,
  /** What the versions sent back before these files held. */
  held?: Held,
): string[] {
  let entries: string[];
  try {
    entries = readdirSync(worktree);
  } catch {
    return [];
  }

  const swept: string[] = [];
  for (const name of entries) {
    if (!looksLikeProtocolFile(name)) continue;
    const path = join(worktree, name);
    // An earlier attempt's steering folder holds copies of notes the
    // database already keeps: removed whole (a symlink is removed, never
    // followed), never quarantined. So is its status file: the database
    // already read every line it will ever need.
    if (looksLikeSteerFolder(name) || looksLikeStatusFile(name)) {
      try {
        rmSync(path, { recursive: true, force: true });
        swept.push(name);
      } catch {
        // Its name carries an old nonce; nothing reads it again.
      }
      continue;
    }
    // A mailbox that cannot be removed will fail the freshness check at
    // ingestion anyway: it does not carry this attempt's nonce.
    if (quarantineMailbox(path, root, runId, held)) swept.push(name);
  }
  return swept;
}

/** Take one protocol file out of the way, keeping what can be read safely. False when it is still there. */
export function quarantineMailbox(path: string, root: string | null, runId: number | null, held?: Held): boolean {
  if (root !== null && runId !== null) {
    const read = readMailbox(path);
    if (read.ok) {
      try {
        writeEvidenceFile(root, runId, `quarantine-${randomBytes(4).toString("hex")}-${basename(path)}`, withoutKeysIn(read.raw, text => agentFileWithoutKeys(answerOf(text, held)).text));
      } catch {
        // Quarantine is best-effort; removal below is not.
      }
    }
  }
  try {
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Capture the park's evidence: the complete working state against the base
 * revision, and the porcelain inventory that names what the diff cannot —
 * untracked and staged files included. External diff drivers and textconv
 * are disabled by name: both run repository-configured commands, and this
 * capture must not execute anything the agent may have just written.
 */
export async function captureParkEvidence(
  store: Store,
  git: (file: string, args: readonly string[], options?: { cwd?: string }) => Promise<ExecResult>,
  worktree: string,
  baseRevision: string | null,
  root: string,
  runId: number,
  now: Date,
): Promise<number[]> {
  const captures: { kind: Artifact["kind"]; name: string; args: string[] }[] = [
    {
      kind: "diff",
      name: "diff.patch",
      args:
        baseRevision === null
          ? ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--no-color"]
          : ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--no-color", baseRevision, "--", "."],
    },
    {
      kind: "status",
      name: "status.txt",
      args: ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"],
    },
  ];

  const ids: number[] = [];
  for (const { kind, name, args } of captures) {
    const result = await git("git", args, { cwd: worktree });
    const command = `git ${args.filter(a => a !== "--no-optional-locks").join(" ")} (exit ${result.code})`;
    // A failed capture is stored as the failure it is — stderr under the
    // same key, labeled by its exit code — never silently skipped, because
    // "no diff shown" and "diff capture failed" read very differently at 7am.
    const content = Buffer.from(result.code === 0 ? result.stdout : result.stderr, "utf8");
    ids.push(storeEvidence(store, root, runId, kind, name, content, command, now));
  }
  return ids;
}

/** The terminal diff-stat and its file rows: src/contracts/diff-stat.ts. */
export type { DiffStat, DiffStatFile } from "./contracts/diff-stat.js";

const DIFF_STAT_FILE_LIMIT = 400;

/**
 * Parse `git diff --numstat -z` output. NUL-delimited, so filenames are never
 * guessed out of patch headers (Codex roadmap review, scope cut A.3): plain
 * entries are one token "adds\tdels\tpath"; renames are "adds\tdels\t" with
 * the two paths as the following tokens. Binary files carry "-" counts,
 * recorded as null — never coerced to zero.
 */
export function parseNumstat(raw: string, base: string, head: string): DiffStat {
  const tokens = raw.split("\u0000").filter(token => token.length > 0);
  const files: DiffStatFile[] = [];
  let additions = 0;
  let deletions = 0;
  let binaryCount = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    const parts = token.split("\t");
    if (parts.length < 3) continue; // not a numstat entry this parser knows
    const adds = parts[0] === "-" ? null : Number(parts[0]);
    const dels = parts[1] === "-" ? null : Number(parts[1]);
    if ((adds !== null && !Number.isFinite(adds)) || (dels !== null && !Number.isFinite(dels))) continue;
    let path = parts.slice(2).join("\t");
    let renamedFrom: string | undefined;
    if (path === "") {
      // Rename: the next two tokens are the old and new paths.
      renamedFrom = tokens[i + 1];
      path = tokens[i + 2] ?? "";
      i += 2;
      if (path === "") continue;
    }
    if (adds === null || dels === null) binaryCount += 1;
    additions += adds ?? 0;
    deletions += dels ?? 0;
    files.push({ path, additions: adds, deletions: dels, ...(renamedFrom === undefined ? {} : { renamedFrom }) });
  }
  const kept = files.slice(0, DIFF_STAT_FILE_LIMIT);
  return {
    schema: 1,
    base,
    head,
    fileCount: files.length,
    additions,
    deletions,
    binaryCount,
    files: kept,
    filesTruncated: kept.length < files.length,
  };
}

/**
 * Write the handoff artifact (M6.10): the machine's own statement of where
 * a finished run left the world — workspace identity, exact base and head,
 * which answered decisions the brief carried, and a freshness stamp a
 * successor can PROVE against the branch before spending a token on stale
 * context. This is what makes a cold takeover context-bearing rather than
 * repo-only; a provider session is memory, not a freshness proof.
 */
export function storeHandoffArtifact(
  store: Store,
  root: string,
  { runNotes, ...payload }: Omit<HandoffArtifact, "version"> & { runNotes?: HandoffRunNotes },
  now: Date,
): number {
  const read = readHandoffArtifact({ version: HANDOFF_VERSION, ...payload });
  if (!read.ok) throw new Error(`The handoff does not match its contract: ${read.issues.map(issue => issue.line).join("; ")}`);
  const id = storeEvidence(
    store,
    root,
    payload.runId,
    "handoff",
    "handoff.json",
    Buffer.from(JSON.stringify(read.value, null, 2), "utf8"),
    "machine-authored handoff (exit 0)",
    now,
  );
  // Only the final handoff is saved. Validation can read the same file several times.
  if (runNotes?.omitted.length) store.addRunNote(payload.runId, "Toolroll", `Some details were left out (${runNotes.omitted.join(", ")}).`, now);
  if (runNotes?.replyNotes.length) store.addRunNote(payload.runId, "Builder", withoutKeys(runNotes.replyNotes.join("\n")), now);
  return id;
}

export { scanForSecrets, type SecretHit, SECRET_PATTERNS };

/** The first secret shape on a line that is not a placeholder, if any. */
function realSecretShape(line: string): string | null {
  for (const { name } of SECRET_PATTERNS) {
    for (const match of matchesOf(name, line)) {
      if (!isPlaceholderSecret(name, line, match)) return name;
    }
  }
  return null;
}

/** A secret shape the diff ADDS, with the patch line (for redaction) and
 * the file and line it lands on at the new head (for the alert). */
export type PatchSecretHit = SecretHit & { file: string; fileLine: number };

/**
 * Scan a unified diff for secrets it commits: only added lines count —
 * removing a line cannot commit a secret, and context lines were already
 * there — and documented or reserved placeholders are not secrets.
 */
export function scanPatchForSecrets(patch: string): PatchSecretHit[] {
  const hits: PatchSecretHit[] = [];
  const lines = patch.split("\n");
  let file = "";
  let inHunk = false;
  let next = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      file = /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1] ?? "";
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk !== null) {
      inHunk = true;
      next = Number(hunk[1]);
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("+++ ")) file = line.slice(4).replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("+")) {
      const name = realSecretShape(line.slice(1));
      if (name !== null) hits.push({ name, line: index + 1, file, fileLine: next });
      next += 1;
    } else if (line.startsWith(" ")) next += 1;
  }
  return hits;
}

/** Keep the diff sign when hiding a credential so the file counts and subsequent line numbers survive. */
export function redactPatchLines(patch: string): string {
  return redactSecretLines(patch, scanPatchForSecrets(patch), "+");
}

/** The same representation for saved changes, older verified patches, and a fresh Git fallback. */
export function savedPatch(raw: string): string {
  return redactPatchLines(hideKeyFiles(raw, "saved"));
}

/** Compare against the verified bytes, including the exact prefix for a capped capture. */
export function matchesTerminalDiff(raw: string, verified: Buffer, truncated: boolean): boolean {
  if (truncated && verified.length === 0) return false;
  const matches = (patch: string) => {
    const bytes = Buffer.from(patch);
    return (truncated ? bytes.subarray(0, verified.length) : bytes).equals(verified);
  };
  // Before whole-file masking, capture replaced only flagged additions, including their sign.
  if (matches(savedPatch(raw)) || matches(redactSecretLines(raw, scanPatchForSecrets(raw)))) return true;
  // A short-lived capture format also hid a file quoting the placeholder.
  // Reproduce those bytes solely for verification, never for a fresh review.
  if (!previouslyMasked(raw)) return false;
  const prior = raw.split(/(?<=\n)(?=diff --git )/).map(file =>
    patchLines(file, privateKeyIn(file) || previouslyMasked(file))).join("");
  return matches(redactPatchLines(prior));
}

/** The alert for a candidate head with a flagged added line: where each
 * hit is and what to do, without repeating the value. */
export function secretAlert(hits: readonly PatchSecretHit[], runId: number): { subject: string; body: string } {
  const shown = hits.slice(0, 5).map(hit => `${hit.file}:${hit.fileLine} (${hit.name})`);
  const more = hits.length > shown.length ? `, and ${hits.length - shown.length} more` : "";
  return {
    subject: `Run #${runId} adds what looks like a key`,
    body:
      `${hits.length === 1 ? "An added line looks" : `${hits.length} added lines look`} like a real key: ${shown.join(", ")}${more}. ` +
      `This run won't be published and the saved diff hides ${hits.length === 1 ? "that line" : "those lines"}. ` +
      `If this is a real key, rotate it and rewrite the branch. If it's a test value, assemble it at run time.`,
  };
}

/** Replace every hit line with a marker naming what was found — the display copy holds no secret. */
export function redactSecretLines(text: string, hits: readonly SecretHit[], prefix: "" | "+" = ""): string {
  if (hits.length === 0) return text;
  const flagged = new Map(hits.map(hit => [hit.line, hit.name]));
  return text
    .split("\n")
    .map((line, index) => {
      const name = flagged.get(index + 1);
      return name === undefined ? line : `${prefix}[redacted: ${name} detected on this line]`;
    })
    .join("\n");
}

/**
 * One text an agent wrote as it is kept or shown: the one place where the scan by line, the reading for keys and any
 * places the caller hides itself (`apart`) meet. Each judges the text as it was written, since what one of them hides is
 * how another knows what belongs to it, and what any of them hides stays hidden. A line isn't taken for a key that is
 * already hidden in it, unless one still shows in `reading`, the same lines with those places taken out in another way.
 */
export function hiddenByAny(text: string, { beside = false, apart = [], reading = "" }: { beside?: boolean; apart?: readonly Hidden[]; reading?: string } = {}): string {
  const hits = [...scanForSecrets(without(text, apart)), ...scanForSecrets(reading)], places = keyPlaces(text, { beside, apart });
  if (hits.length > 0) {
    const names = new Map(hits.map(hit => [hit.line, hit.name]));
    let start = 0;
    for (const [at, line] of text.split("\n").entries()) {
      const name = names.get(at + 1);
      if (name !== undefined) places.push({ start, end: start + line.length, shown: allRedacted(name) });
      start += line.length + 1;
    }
  }
  return without(text, places);
}

/** An agent's own file or reply as it is saved, and whether anything in it was hidden. */
export function savedAgentAnswer(said: string | Answer): { text: string; hidden: boolean } {
  const { text: raw } = asAnswer(said), kept = agentFileWithoutKeys(said), hits = scanForSecrets(raw);
  if (hits.length === 0) return kept;
  // Its lines are the ones the scan read only when it is written again just as it was, with none of them joined.
  const aligned = kept.text === raw || (keepsItsLines(raw) && kept.text.split("\n").length === raw.trimEnd().split("\n").length);
  return { text: aligned ? redactSecretLines(kept.text, hits) : allRedacted(hits[0]!.name), hidden: true };
}

/**
 * Fit a DiffStat under its cap by shedding FILES, never bytes (audit C-4):
 * a structured artifact cut mid-token is not a smaller stat, it is no stat.
 * Aggregate counts always survive; the file list shrinks until the encoded
 * JSON fits, and filesTruncated says so.
 */
export function budgetedStatJson(stat: DiffStat): Buffer {
  const cap = EVIDENCE_CAPS["diff-stat"];
  let files = stat.files;
  for (;;) {
    const candidate: DiffStat = {
      ...stat,
      files,
      filesTruncated: stat.filesTruncated || files.length < stat.files.length,
    };
    const encoded = Buffer.from(JSON.stringify(candidate), "utf8");
    if (encoded.length <= cap || files.length === 0) return encoded;
    files = files.slice(0, Math.floor(files.length / 2));
  }
}

/**
 * Capture the TERMINAL diff — the immutable base→head patch of a run that
 * committed, taken before its worktree is released (M5.3; the Codex scope
 * cut is the spec). Two artifacts: the bounded plain patch, and a
 * machine-parsed stat whose filenames came NUL-delimited from git, never
 * from patch headers. Same execution posture as the park capture: external
 * diff drivers and textconv disabled by name, because this must not run
 * anything the agent may have just written. A no-change run stores the
 * explicit zero-stat rather than storing nothing — "no diff" and "capture
 * failed" have to read differently.
 */
const TRANSIENT_DIFF_BLOAT = /(?:^|\/)(?:tmp|\.tmp|npm-cache|\.npm|\.cache|node_modules)\//i;

/** Whether a path looks like temp/cache bloat inside a worktree (omitted only when full diff overflows). */
export function isTransientDiffBloat(path: string): boolean {
  return TRANSIENT_DIFF_BLOAT.test(path);
}

/**
 * Extracts all non-binary, non-temp/cache paths from raw `git diff --numstat -z` output
 * without the 400-file summary cap, sorting real project source files before `evidence/`.
 */
export function cleanSourcePathsFromNumstat(raw: string, limit = 200): string[] {
  const parts = raw.split("\0");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    const tab1 = entry.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = entry.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;
    const adds = entry.slice(0, tab1);
    const dels = entry.slice(tab1 + 1, tab2);
    let path = entry.slice(tab2 + 1);
    // Rename/copy entry in -z mode: empty path after second tab, followed by old\0new\0.
    if (path === "" && i + 2 < parts.length) {
      path = parts[i + 2] ?? "";
      i += 2;
    }
    if (!path || adds === "-" || dels === "-" || isTransientDiffBloat(path)) continue;
    out.push(path);
  }
  out.sort((a, b) => {
    const aEv = a.startsWith("evidence/") ? 1 : 0;
    const bEv = b.startsWith("evidence/") ? 1 : 0;
    return aEv - bEv || a.localeCompare(b);
  });
  return out.slice(0, limit);
}

export async function captureTerminalDiff(
  store: Store,
  git: (file: string, args: readonly string[], options?: { cwd?: string }) => Promise<ExecResult>,
  worktree: string,
  base: string,
  head: string,
  root: string,
  runId: number,
  now: Date,
): Promise<{ diffId: number; statId: number }> {
  const statArgs = ["--no-optional-locks", "diff", "--numstat", "-z", base, head];
  const stat = await git("git", statArgs, { cwd: worktree });
  const statCommand = `git ${statArgs.filter(a => a !== "--no-optional-locks").join(" ")} (exit ${stat.code})`;
  const parsedStat = stat.code === 0 ? parseNumstat(stat.stdout, base, head) : null;

  const patchArgs = ["--no-optional-locks", "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, head];
  let patch = await git("git", patchArgs, { cwd: worktree });
  let patchCommand = `git ${patchArgs.filter(a => a !== "--no-optional-locks").join(" ")} (exit ${patch.code})`;
  let fallbackTruncated = false;

  // If full diff failed (e.g. exit 125 stdout cap from committed temp/cache bloat), retry with non-binary source files.
  if (patch.code !== 0 && stat.code === 0) {
    const cleanPaths = cleanSourcePathsFromNumstat(stat.stdout, 200);
    if (cleanPaths.length > 0) {
      const filteredArgs = ["--no-optional-locks", "--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-color", base, head, "--", ...cleanPaths];
      const retried = await git("git", filteredArgs, { cwd: worktree });
      if (retried.code === 0) {
        patch = retried;
        patchCommand = `git diff --no-ext-diff --no-textconv --no-color ${base} ${head} -- <${cleanPaths.length} source files> (exit 0)`;
        fallbackTruncated = true;
      }
    }
  }

  // The secret scan (audit IV-7): a committed credential must not gain a
  // SECOND durable, console-served copy. Hit lines are redacted in the
  // stored artifact, the row says redacted, a page names the branch — and
  // the publication gate refuses to push a redacted run's branch anywhere.
  // Only lines the diff adds count, and the alert is one per candidate head:
  // every gate over the same head would otherwise repeat it.
  const rawPatch = patch.code === 0 ? patch.stdout : patch.stderr;
  const hits = patch.code === 0 ? scanPatchForSecrets(rawPatch) : [];
  const patchContent = Buffer.from(rawPatch, "utf8");
  const diffId = storeEvidence(store, root, runId, "terminal-diff", "terminal-diff.patch", patchContent, patchCommand, now, {
    redacted: hits.length > 0,
    captureStatus: patch.code === 0 ? "ok" : "failed",
    ...(fallbackTruncated ? { sourceBytesOriginal: patchContent.length + 1 } : {}),
  });
  if (hits.length > 0) {
    store.enqueueNotification(
      {
        source: { run: runId },
        dedupeKey: `secret:${head}`,
        kind: "secret-detected",
        pushClass: "attention",
        link: `/r/${runId}`,
        ...secretAlert(hits, runId),
      },
      now,
    );
  }

  const statContent =
    parsedStat !== null
      ? budgetedStatJson(parsedStat)
      : Buffer.from(stat.stderr, "utf8");
  const statId = storeEvidence(store, root, runId, "diff-stat", "terminal-diff-stat.json", statContent, statCommand, now, {
    captureStatus: stat.code === 0 ? "ok" : "failed",
  });

  return { diffId, statId };
}

/**
 * The live peek's base snapshot (live-peek v3 §1), captured in the same
 * pre-spawn window that computed `base` itself — one `ls-tree` against the
 * project clone (NEVER a worktree), lazy-fetch and replace-refs disabled
 * on argv, the child's environment reduced to an allowlist that contains
 * no GIT_* at all. The parsed listing is round-tripped through the strict
 * snapshot codec: any entry the codec refuses — including paths the UTF-8
 * decode mangled into U+FFFD — refuses the WHOLE snapshot, recorded as a
 * failed capture. Integrity class: the database's own, claimed as nothing
 * more (round-3 finding 42).
 */
export async function captureBaseTree(
  store: Store,
  git: (file: string, args: readonly string[], options?: { cwd?: string; envAllowlist?: readonly string[] }) => Promise<ExecResult>,
  repoRoot: string,
  repo: string,
  base: string,
  root: string,
  runId: number,
  now: Date,
): Promise<{ ok: boolean }> {
  // Fail-soft throughout: a snapshot that cannot capture disables the live
  // peek for this run and NOTHING else — the build must proceed untouched,
  // and an invalid run refuses later at the invocation gateway, typed.
  try {
    return await captureBaseTreeInner(store, git, repoRoot, repo, base, root, runId, now);
  } catch {
    return { ok: false };
  }
}

async function captureBaseTreeInner(
  store: Store,
  git: (file: string, args: readonly string[], options?: { cwd?: string; envAllowlist?: readonly string[] }) => Promise<ExecResult>,
  repoRoot: string,
  repo: string,
  base: string,
  root: string,
  runId: number,
  now: Date,
): Promise<{ ok: boolean }> {
  const args = [...noLazyFetch(), "-c", "protocol.allow=never", "--no-replace-objects", "--no-optional-locks", "ls-tree", "-r", "-l", "-z", base];
  // `git` is the builder's hardened checkout git (a frozen view): on a git without --no-lazy-fetch it refuses a partial
  // clone from the same config it runs with (teardown-git.ts lazyFetchSetting).
  const listed = await git("git", args, { cwd: repoRoot, envAllowlist: ["PATH", "HOME"] });
  const command = `git ls-tree -r -l -z ${base} (exit ${listed.code})`;
  const refuse = (): { ok: false } => {
    storeEvidence(store, root, runId, "base-tree", "base-tree.json", Buffer.alloc(0), command, now, {
      captureStatus: "failed",
    });
    return { ok: false };
  };
  if (listed.code !== 0) return refuse();
  const entries: BaseTreeEntry[] = [];
  for (const record of listed.stdout.split("\u0000")) {
    if (record === "") continue;
    // "<mode> <type> <sha> <size>\t<path>" — size is "-" for gitlinks.
    const tab = record.indexOf("\t");
    if (tab < 0) return refuse();
    const head = record.slice(0, tab).trim().split(/\s+/);
    const path = record.slice(tab + 1);
    const [mode, , sha, sizeText] = head;
    if (head.length !== 4 || mode === undefined || sha === undefined || sizeText === undefined) return refuse();
    const size = sizeText === "-" ? 0 : Number(sizeText);
    entries.push({ path, mode, sha, size });
    if (entries.length > 20_000) return refuse();
  }
  const encoded = encodeBaseTreeSnapshot({ repo, run: runId, base, entries });
  // The strict codec is the gate: what it cannot re-read, nothing stores.
  if (parseBaseTreeSnapshot(encoded) === null) return refuse();
  storeEvidence(store, root, runId, "base-tree", "base-tree.json", Buffer.from(encoded, "utf8"), command, now, {
    captureStatus: "ok",
  });
  return { ok: true };
}
