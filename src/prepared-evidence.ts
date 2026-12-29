/** Committed image inventory, never claimed checks, completion, or approval. */
import { noLazyFetch, viewedGitSync } from './teardown-git.js';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { imageDimensions, looksLikeProtocolFile, readMailbox, SCREENSHOT_BYTE_CAP, validateScreenshotBytes } from './evidence.js';
import { parseProofAsWritten, PROOF_LIMITS, proofKeeper, SCREENSHOT_EVIDENCE_MIN_BYTES, SCREENSHOT_EVIDENCE_MIN_HEIGHT, SCREENSHOT_EVIDENCE_MIN_WIDTH, serializeProof, type ParsedProof } from './proof.js';
import type { Held } from './secret-shapes.js';

export const PREPARED_EVIDENCE_FILE = 'standing-orders.evidence.json';
/** Read flags: --no-lazy-fetch where git has it; a partial clone is refused where it doesn't (teardown-git.ts). */
export const preparedEvidenceGit = (): string[] => ['--literal-pathspecs', ...noLazyFetch(), '-c', 'protocol.allow=never', '--no-replace-objects', '--no-optional-locks'];
const nextAction = 'Ask Codex to prepare review screenshots and commit them with standing-orders.evidence.json, then review the new result.';
const fail = (detail: string): never => { throw Error(`Review screenshots are not ready. ${nextAction} ${detail}`); };
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** `held`: what the committed list held, all of it. `proof` is written again from what was read, and can no longer say. */
export type PreparedEvidence = { proof: ParsedProof; held: Held; files: { path: string; sha256: string; cap: number }[] };

/** Reads immutable Git objects; local/untracked files cannot fill a missing entry. */
export function readPreparedEvidence(repo: string, candidate: string, required = false): PreparedEvidence | null {
  if (!/^[a-f0-9]{40}$/.test(candidate)) fail('The saved commit is invalid.');
  const git = (args: string[], cap: number): Buffer => {
    try {
      // Every git version through a frozen read view, bounded (eval-harness review 1, finding 7).
      const ran = viewedGitSync(repo, [...preparedEvidenceGit(), ...args], { timeoutMs: 10_000, maxBuffer: cap, buffer: true });
      if (ran.status !== 0) throw new Error('git failed');
      return ran.stdout;
    } catch { return fail('The committed screenshot inventory could not be read.'); }
  };
  const blob = (path: string, cap: number, shown = path): Buffer | null => {
    const entries = git(['ls-tree', '-z', '-l', candidate, '--', path], 2048).toString('utf8').split('\0').filter(Boolean);
    if (!entries.length) return null;
    const match = /^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t([\s\S]+)$/.exec(entries[0]!);
    if (entries.length !== 1 || !match || match[4] !== path) fail(`${shown} must be a committed regular file.`);
    const size = Number(match![3]);
    if (!Number.isSafeInteger(size) || size > cap) fail(`${shown} exceeds the supported evidence size.`);
    const bytes = git(['cat-file', 'blob', match![2]!], cap);
    if (bytes.length !== size || createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== match![2]) fail(`${shown} could not be read completely or its Git identity changed.`);
    return bytes;
  };
  const raw = blob(PREPARED_EVIDENCE_FILE, PROOF_LIMITS.payload);
  if (raw === null) { if (required) fail('No committed screenshot inventory was found.'); return null; }
  let body: Record<string, unknown>;
  try { body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>; }
  catch { return fail('The screenshot inventory must be valid JSON.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['version', 'screenshots'].includes(key)) ||
      !Array.isArray(body['screenshots']) || body['screenshots'].some(shot => !shot || typeof shot !== 'object' || Array.isArray(shot) || Object.keys(shot).some(key => !['path', 'caption'].includes(key)))) {
    fail('The inventory may contain only version 1 and screenshots with path and caption.');
  }
  // Each picture is found by the name the inventory gives it; what is said about it here is cleaned.
  const parsed = parseProofAsWritten(raw.toString('utf8'));
  if (!parsed.ok) return fail(parsed.problems.map(problem => problem.message).join('; '));
  if (required && parsed.proof.screenshots.length === 0) fail('The committed inventory has no screenshots.');
  const shown = proofKeeper(parsed, new Set());
  const files = [{ path: PREPARED_EVIDENCE_FILE, sha256: digest(raw), cap: PROOF_LIMITS.payload }];
  for (const shot of parsed.proof.screenshots) {
    if (shot.path.split('/').some(part => /^\.git$/i.test(part) || looksLikeProtocolFile(part))) fail('A screenshot cannot name Git metadata or a prior attempt’s protocol file.');
    const bytes = blob(shot.path, SCREENSHOT_BYTE_CAP, shown(shot.path));
    if (bytes === null) fail(`${shown(shot.path)} is not committed in this result.`);
    const image = validateScreenshotBytes(bytes!);
    if (!image.ok) return fail(`${shown(shot.path)}: ${image.problem}`);
    const dims = imageDimensions(bytes!, image.kind);
    if (bytes!.length < SCREENSHOT_EVIDENCE_MIN_BYTES || !dims || dims.width < SCREENSHOT_EVIDENCE_MIN_WIDTH || dims.height < SCREENSHOT_EVIDENCE_MIN_HEIGHT) fail(`${shown(shot.path)} needs a readable screenshot of at least ${SCREENSHOT_EVIDENCE_MIN_BYTES} bytes and ${SCREENSHOT_EVIDENCE_MIN_WIDTH}×${SCREENSHOT_EVIDENCE_MIN_HEIGHT} pixels.`);
    files.push({ path: shot.path, sha256: digest(bytes!), cap: SCREENSHOT_BYTE_CAP });
  }
  return { proof: parsed.proof, held: parsed.held, files };
}

export function preparedScreenshotMatches(inventory: PreparedEvidence, path: string, bytes: Buffer): boolean {
  return inventory.files.some(file => file.path === path && file.sha256 === digest(bytes));
}

/** What is said about the list, as it may be shown. */
export const preparedWords = (inventory: PreparedEvidence, said: string): string => proofKeeper(inventory, new Set())(said);

/** `name` in a folder held open, whatever its own path leads to by now. Node can't open a file relative to a folder, so the
 * system's own name for the open one stands in: macOS takes one by its file number (not on exFAT or a network share). */
function inFolder(folder: number, name: string, platform: NodeJS.Platform): string {
  if (platform === 'linux') return `/proc/self/fd/${folder}/${name}`;
  const { dev, ino } = fstatSync(folder, { bigint: true });
  return `/.vol/${dev}/${ino}/${name}`;
}

// A path checked before opening can be swapped for a junction on Windows.
export function screenshotReadProblem(platform = process.platform): string | null {
  if (platform === 'linux' || platform === 'darwin') return null;
  return `Toolroll cannot safely read screenshots on ${platform === 'win32' ? 'Windows' : 'this system'}. Run this build on a Mac or Linux computer to include them.`;
}

/** A file named by its path in the checkout. Every folder on the way is opened in the one before it, never through a link,
 * so one that's swapped meanwhile leads nowhere else. */
export function readInCheckout(worktree: string, path: string, cap: number, platform = process.platform): ReturnType<typeof readMailbox> {
  const problem = screenshotReadProblem(platform);
  if (problem) return { ok: false, missing: false, problem };
  const refused = { ok: false as const, missing: false, problem: 'its folder is missing or a link' };
  const parts = path.split('/');
  if (parts.some(part => part === '' || part === '.' || part === '..')) return refused;
  let folder: number | undefined;
  try {
    folder = openSync(realpathSync(worktree), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    for (const part of parts.slice(0, -1)) {
      const next = openSync(inFolder(folder, part, platform), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      closeSync(folder);
      folder = next;
    }
    return readMailbox(inFolder(folder, parts.at(-1)!, platform), cap);
  } catch { return refused; } finally { if (folder !== undefined) closeSync(folder); }
}

/** After checkout/setup, read without following links and mint this worker's receipt. */
export function writePreparedEvidence(worktree: string, nonceFile: string, inventory: PreparedEvidence, platform = process.platform): string | null {
  const problem = screenshotReadProblem(platform);
  if (problem) return problem;
  for (const file of inventory.files) {
    const read = readInCheckout(worktree, file.path, file.cap, platform);
    if (!read.ok || !preparedScreenshotMatches(inventory, file.path, read.raw)) fail(`${file.path} no longer matches the saved commit.`);
  }
  writeFileSync(join(worktree, nonceFile), serializeProof(inventory.proof), { flag: 'wx', mode: 0o600 });
  return null;
}
