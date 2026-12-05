/**
 * Tier-2 attestation (Parity II Phase 3, spec v1 D6 + v2 A2 + v3 B3 + v4 C3):
 * a provider outside tier 1 runs ONLY at versions its conformance fixtures
 * were proven against. The check is enforced at the one spawning gateway —
 * this module only states ranges and probes binaries; it spawns no agent.
 *
 * Guarantee, stated exactly (v4 C3): attestation proves the version of the
 * binary OBSERVED AT SPAWN TIME — probe and spawn share one resolved
 * absolute path, revalidated by a fresh stat immediately before use. A
 * concurrent atomic replacement between that stat and the kernel exec is
 * acknowledged as unprovable without content-addressed snapshots, and
 * nothing here claims otherwise.
 *
 * Re-attestation is a release act: run the conformance suite against the
 * new CLI, move `ceiling` in a reviewed commit. Removal criterion (ruling
 * 13's N, fixed): three consecutive minor releases failing conformance
 * without a fixable adapter change retire the adapter, typed.
 */

import { ACP_AGENTS, isAcpProvider } from "./acp-agents.js";
import { execFile } from "node:child_process";
import { realpathSync, statSync, accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { ALL_CREDENTIAL_ENV, type ProviderId } from "./provider.js";
import { RUNTIME_TOOLS } from "./model-catalog.js";
import { withoutLeadTokenEnv } from "./names.js";

export type AttestationRange = {
  /** Lowest plain release the fixtures cover, inclusive. */
  floor: string;
  /** First release the fixtures do NOT cover, exclusive. */
  ceiling: string;
  /** The exact version the current fixture set was recorded against. */
  fixturesAt: string;
};

/** Tier-1 providers deliberately have NO entry: no probe, no new refusal —
 * their spawn road stays byte-identical (spec A2). */
const ATTESTATIONS: Partial<Record<ProviderId, AttestationRange>> = {
  // 0.60.0 was run through the 0.57.0 steps on 2026-12-05 and is NOT attested.
  // No sign-in was reachable, so S1, S3 and S4 could not run, and an untrusted
  // folder now lowers the approval mode instead of refusing. See
  // docs/CERTIFICATION.md, "Gemini CLI 0.60.0 attestation (2026-12-05)".
  gemini: { floor: "0.57.0", ceiling: "0.58.0", fixturesAt: "0.57.0" },
};

export function attestationOf(provider: ProviderId): AttestationRange | null {
  return ATTESTATIONS[provider] ?? null;
}

export type AttestOutcome =
  | { ok: true; executable: string; version: string }
  | { ok: false; problem: string; version: string | null };

export type VersionProbe = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<{ code: number; stdout: string }>;

const PROBE_TIMEOUT_MS = 5_000;

/** Only a PLAIN release attests (v2 A2): prerelease, nightly, malformed,
 * or empty version strings are out of range BY RULE, not by comparison. */
const PLAIN_SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function parsePlain(version: string): [number, number, number] | null {
  const match = PLAIN_SEMVER.exec(version.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function atLeast(a: [number, number, number], b: [number, number, number]): boolean {
  if (a[0] !== b[0]) return a[0] > b[0];
  if (a[1] !== b[1]) return a[1] > b[1];
  return a[2] >= b[2];
}

export function versionInRange(version: string, range: AttestationRange): boolean {
  const v = parsePlain(version);
  const floor = parsePlain(range.floor);
  const ceiling = parsePlain(range.ceiling);
  if (v === null || floor === null || ceiling === null) return false;
  return atLeast(v, floor) && !atLeast(v, ceiling);
}

function supportedSpan(range: AttestationRange): string {
  const floor = parsePlain(range.floor);
  const ceiling = parsePlain(range.ceiling);
  const bounds = `${range.floor} up to, not including, ${range.ceiling}`;
  if (floor !== null && ceiling !== null && floor[0] === ceiling[0] && ceiling[2] === 0 && ceiling[1] > floor[1]) {
    const lastMinor = ceiling[1] - 1;
    const family = lastMinor === floor[1]
      ? `${floor[0]}.${floor[1]}.x`
      : `${floor[0]}.${floor[1]}.x–${ceiling[0]}.${lastMinor}.x`;
    return `${family} (${bounds})`;
  }
  return bounds;
}

/** One shared refusal line for both the pre-spawn gateway and runner readiness:
 * keeps the `installed <binary> <v> is outside this build's attested range`
 * prefix and tells the person how to install a supported version. */
export function unattestedWords(binary: string, installed: string, range: AttestationRange): string {
  const shown = installed.trim() || "(unversioned)";
  const head = `installed ${binary} ${shown} is outside this build's attested range ${supportedSpan(range)}`;
  const toolEntry = Object.entries(RUNTIME_TOOLS).find(([, tool]) => tool.command === binary);
  if (toolEntry === undefined) return head;
  const [toolId, tool] = toolEntry;
  const floor = parsePlain(range.floor);
  const target = floor === null ? range.floor : `${floor[0]}.${floor[1]}`;
  return `${head} — \`toolroll models update ${toolId}\` only moves to the newest release and cannot downgrade; install a supported version with \`npm install -g ${tool.pkg}@${target}\``;
}

/** PATH resolution to ONE absolute realpath — the path the probe runs and
 * the path the gateway spawns (v3 B3: no second resolution). `path`: the
 * PATH searched (agent-detect.ts passes its own; the process's by default). */
export function resolveExecutable(binary: string, path: string = process.env["PATH"] ?? ""): string | null {
  const candidates: string[] = [];
  if (binary.includes("/") || isAbsolute(binary)) {
    candidates.push(binary);
  } else {
    for (const dir of path.split(delimiter)) {
      if (dir !== "") candidates.push(join(dir, binary));
    }
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

type CacheEntry = {
  realpath: string;
  dev: number;
  ino: number;
  ctimeMs: number;
  size: number;
  version: string;
};

const cache = new Map<string, CacheEntry>();

/** Tests only. */
export function resetAttestationCache(): void {
  cache.clear();
}

const defaultProbe: VersionProbe = (file, args, timeoutMs) =>
  new Promise(resolve => {
    // A version probe needs NO credential (Codex gemini verify, finding
    // 2): strip every provider key from the child so an authoritative
    // attestation spawn cannot leak one.
    const env: Record<string, string | undefined> = withoutLeadTokenEnv({ ...process.env });
    for (const name of ALL_CREDENTIAL_ENV) delete env[name];
    execFile(file, [...args], { timeout: timeoutMs, encoding: "utf8", env }, (error, stdout) => {
      resolve({ code: error === null ? 0 : 1, stdout: String(stdout ?? "") });
    });
  });

/**
 * The pre-spawn check (v2 A2): resolve, revalidate, probe if anything
 * moved, compare. Every failure is a typed refusal with words — never a
 * throw, never a silent pass. Returns null for tier-1 providers.
 */
export async function attestProvider(
  provider: ProviderId,
  binary: string,
  probe: VersionProbe = defaultProbe,
): Promise<AttestOutcome | null> {
  // An ACP agent runs only on a passed conformance check of the exact binary here (docs/plans/acp-adapter.md
  // § Admission). Absence is denial: there is no "tier 1, allow" for it. The check itself arrives with layer E;
  // until then no ACP agent runs.
  if (isAcpProvider(provider)) {
    return { ok: false, problem: `${ACP_AGENTS[provider].name} isn't checked on this computer — run \`toolroll agents check ${provider}\``, version: null };
  }
  const range = attestationOf(provider);
  if (range === null) return null;

  const resolved = resolveExecutable(binary);
  if (resolved === null) {
    return { ok: false, problem: `${binary} is not installed on this runner's PATH`, version: null };
  }
  let stat: { dev: number; ino: number; ctimeMs: number; size: number };
  try {
    const s = statSync(resolved);
    stat = { dev: s.dev, ino: s.ino, ctimeMs: s.ctimeMs, size: s.size };
  } catch {
    return { ok: false, problem: `${resolved} vanished while being checked`, version: null };
  }

  const cached = cache.get(provider);
  let version: string;
  if (
    cached !== undefined &&
    cached.realpath === resolved &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.size === stat.size
  ) {
    version = cached.version;
  } else {
    const answer = await probe(resolved, ["--version"], PROBE_TIMEOUT_MS);
    const raw = answer.stdout.trim().slice(0, 100);
    if (answer.code !== 0 || raw === "") {
      cache.delete(provider);
      return { ok: false, problem: `${resolved} did not answer --version`, version: null };
    }
    if (parsePlain(raw) === null) {
      cache.delete(provider);
      return {
        ok: false,
        problem: `${binary} reports version \`${raw}\` — only plain releases attest, and this is not one`,
        version: raw,
      };
    }
    version = raw;
    cache.set(provider, { realpath: resolved, ...stat, version });
  }

  if (!versionInRange(version, range)) {
    return {
      ok: false,
      problem: unattestedWords(binary, version, range),
      version,
    };
  }
  return { ok: true, executable: resolved, version };
}

/** What the installed CLI says its version is, with no range attached: a recogniser's own check (exhaustion.ts), asked of
 * the exact executable PATH resolves on this runner, only when a terminal already reads as a plan limit. Null: no answer. */
export async function reportedVersion(binary: string, probe: VersionProbe = defaultProbe): Promise<string | null> {
  const resolved = resolveExecutable(binary);
  if (resolved === null) return null;
  const answer = await probe(resolved, ["--version"], PROBE_TIMEOUT_MS);
  const raw = answer.stdout.trim().slice(0, 100);
  return answer.code !== 0 || raw === "" ? null : raw;
}
