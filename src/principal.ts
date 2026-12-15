/**
 * The branded approver principal (mate arc, ruling 3).
 *
 * Every act the lead proposes and every confirmation an operator taps
 * runs under a principal that PROVES it was authenticated — a password
 * ceremony, or a cookie session the edge already proved (csrf, role,
 * generation) and this module re-proves against the approver row. The
 * maker is module-private and the brand is RUNTIME (slice-1 review,
 * finding 3): a principal is frozen at mint and remembered in a private
 * set, so a structural look-alike, a mutated copy, or a repos list edited
 * after the fact is refused by `isVerifiedApprover` and `reproveApprover`.
 * Personal history may span registries. Tools always use this turn's repos.
 */
import { createHash } from "node:crypto";
import { projectAccessAllows, type ProjectAccess } from "./project-access.js";
import type { Store } from "./store.js";
import { authenticateAccount } from "./scope.js";

declare const verifiedApproverBrand: unique symbol;

export type VerifiedApprover = {
  readonly [verifiedApproverBrand]: true;
  readonly name: string;
  /** The approver row's credential generation at mint; re-proved on every use. */
  readonly generation: number;
  /** The admitted repos, in the surface's own order — `r1..rN` maps by index. */
  readonly repos: readonly string[];
  readonly ceilingDigest: string;
  /** Only a personal, unrestricted sign-in can continue across a change of projects. */
  readonly allProjects: boolean;
  readonly history: string;
  readonly scope: Scope;
  acceptsHistory(digest: string): boolean;
  acceptsCeiling(digest: string): boolean;
};

/** Access is a set. The immutable turn snapshot, never this hash, defines r1..rN. */
const orderedDigest = (repos: readonly string[]) => createHash("sha256").update(repos.join("\n")).digest("hex");
export function ceilingDigestOf(repos: readonly string[]): string {
  return orderedDigest([...new Set(repos)].sort());
}

export function matchesCeiling(repos: readonly string[], digest: string): boolean {
  return digest === ceilingDigestOf(repos) || digest === orderedDigest(repos);
}

// Each project has its own fingerprint so a background note can prove membership
// without guessing which projects were registered when the conversation opened.
export const ALL_PROJECTS_HISTORY = "all-projects";
export function personalHistory(generation: number, repos: ProjectAccess): string {
  return repos === null ? ALL_PROJECTS_HISTORY : `scoped:${generation}:${[...new Set(repos)].sort().map(repo => orderedDigest([repo])).join(":")}`;
}

export function historyIncludesProject(saved: string, owner: { generation: number; projects: ProjectAccess }, repo: string): boolean {
  // Only a full account can read legacy bare hashes.
  if (!saved.includes(":")) return owner.projects === null;
  if (!projectAccessAllows(owner.projects, repo)) return false;
  return saved.startsWith(`scoped:${owner.generation}:`) && saved.split(":").includes(orderedDigest([repo]));
}

export function admitsHistory(history: string, saved: unknown): boolean {
  return history === ALL_PROJECTS_HISTORY || history === saved;
}

type Scope = "personal" | "restricted" | "fixed";

/** Every principal this process minted. Membership IS the brand at runtime. */
const minted = new WeakSet<object>();

function verified(row: { name: string; generation: number; repos: readonly string[] }, history: string, scope: Scope): VerifiedApprover {
  const allProjects = history === ALL_PROJECTS_HISTORY;
  const ceilingDigest = ceilingDigestOf(row.repos), legacy = orderedDigest(row.repos);
  const who = Object.freeze({
    name: row.name,
    generation: row.generation,
    repos: Object.freeze([...row.repos]),
    ceilingDigest, allProjects, history, scope,
    acceptsHistory: (saved: string) => admitsHistory(history, saved),
    acceptsCeiling: (digest: string) => allProjects || digest === ceilingDigest || digest === legacy,
  }) as unknown as VerifiedApprover;
  minted.add(who);
  return who;
}

/** True only for an object this module minted — never for a structural copy. */
export function isVerifiedApprover(value: unknown): value is VerifiedApprover {
  return typeof value === "object" && value !== null && minted.has(value);
}

export type PrincipalRefusal = { ok: false; reason: "no-approvers" | "unknown" | "revoked" | "locked" | "not-an-approver" | "generation" | "forged" };

/** The password road: the CLI, and any ceremony that retypes it. */
export function verifyApproverByPassword(
  store: Store,
  name: string,
  token: string,
  repos: readonly string[],
  scope: Scope = "fixed",
): { ok: true; who: VerifiedApprover } | PrincipalRefusal {
  const account = authenticateAccount(store, name, token);
  if (!account.ok) return { ok: false, reason: account.reason };
  if (account.role !== "approver") return { ok: false, reason: "not-an-approver" };
  return verifyApproverStanding(store, name, account.generation, repos, scope);
}

/**
 * The session road: the edge has already proved the cookie, csrf, and the
 * origin, and holds the generation the session was opened under. This
 * re-proves the ROW — present, an approver, not revoked, SAME generation —
 * so a name alone mints nothing, and a credential rotation since the
 * session opened ends the principal.
 */
export function verifyApproverStanding(
  store: Store,
  name: string,
  generation: number,
  repos: readonly string[],
  scope: Scope = "fixed",
): { ok: true; who: VerifiedApprover } | PrincipalRefusal {
  const account = store.accountOf(name);
  if (account === null) return { ok: false, reason: "unknown" };
  if (account.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (account.role !== "approver") return { ok: false, reason: "not-an-approver" };
  if (account.generation !== generation) return { ok: false, reason: "generation" };
  const admitted = account.projects === null ? repos : repos.filter(repo => projectAccessAllows(account.projects, repo));
  const history = scope === "fixed" ? ceilingDigestOf(admitted) : personalHistory(generation, scope === "personal" && account.projects === null ? null : admitted);
  return { ok: true, who: verified({ name, generation, repos: admitted }, history, scope) };
}

/** Re-prove a principal minted earlier: minted here, intact, same row, same generation, still an approver. */
export function reproveApprover(store: Store, who: VerifiedApprover): { ok: true } | PrincipalRefusal {
  if (!isVerifiedApprover(who) || ceilingDigestOf(who.repos) !== who.ceilingDigest) return { ok: false, reason: "forged" };
  const account = store.accountOf(who.name);
  if (account === null) return { ok: false, reason: "unknown" };
  if (account.revokedAt !== null) return { ok: false, reason: "revoked" };
  if (account.role !== "approver") return { ok: false, reason: "not-an-approver" };
  if (account.generation !== who.generation) return { ok: false, reason: "generation" };
  if (who.allProjects && account.projects !== null) return { ok: false, reason: "generation" };
  return { ok: true };
}
