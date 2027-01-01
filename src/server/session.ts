/** Browser sessions and the signed-in caller of a request. */
import { type ChatDraft } from "../converse.js";
import { type Principal } from "../operate-remote.js";
import { resultReaderOf } from "../work-reads.js";
import { type Store } from "../store.js";
import { type Authority } from "../local-owner.js";
import { createHash } from "node:crypto";
import { type Server } from "node:http";

/** A user agent, reduced to safe display words — never echoed raw. */
export function oneLineUa(raw: string | string[] | undefined): string {
  const text = Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
  if (/iphone|ipad/i.test(text)) return "an iPhone or iPad";
  if (/android/i.test(text)) return "an Android device";
  if (/mac os/i.test(text)) return "a Mac";
  if (/windows/i.test(text)) return "a Windows machine";
  return "a device";
}

export const SESSION_COOKIE = "standing-orders_session";
/** Stands in for "no project" in a ceiling: no folder resolves to it, so it admits nothing. */
export const NO_PROJECT = "/\0no-project";
/** Where `up`'s one-time sign-in link points, and how long it works. */
export const SIGN_IN_LINK_PATH = "/login/once/";
export const SIGN_IN_LINK_MS = 10 * 60_000;
/** A cookie idles out after half a day and dies outright after a week. */
export const SESSION_IDLE_MS = 12 * 60 * 60_000;
export const SESSION_ABSOLUTE_MS = 7 * 24 * 60 * 60_000;
/** A session's lifetime, the one reading: within its idle and absolute limits (sign-in lookup and every act use it). */
export const sessionWithinLifetime = (session: { lastSeen: number; createdAt: number }, now: number): boolean =>
  now - session.lastSeen <= SESSION_IDLE_MS && now - session.createdAt <= SESSION_ABSOLUTE_MS;
/** An approval nonce is a rendered form, not a standing right — it ages out fast. */
export const NONCE_TTL_MS = 15 * 60_000;
export const NONCE_CAP = 500;

/** Read-only fragment polls that must never refresh session activity (arc 1). */
export const NO_TOUCH_FRAGMENTS: ReadonlySet<string> = new Set(["1", "facts", "peek", "rail", "transcript"]);


export type Session = {
  name: string;
  csrf: string;
  /** v147 (easy-start C1): full, or the local owner's restricted authority. Set when the session is made; never changed. */
  authority: Authority;
  /** v147: a local owner's session stands only while local mode is on at this generation (null for a full session). */
  localGeneration: number | null;
  /** v147 (C2, filled in by the browser-key wave): the console start whose mutation key this session holds, and a hash of
   * that key (never the key). Null: no key yet, or a session saved before v147 — stale, so mutations ask to reconnect. */
  keyEpoch: string | null;
  keyHash: string | null;
  /** v29: the account's standing at login — the central gate reads it;
   * the revocation cascade kills the session outright. */
  role: "approver" | "viewer";
  /** The approver generation at login: credential rotation kills the cookie. */
  generation: number;
  createdAt: number;
  lastSeen: number;
  /** The open project — a VIEW FILTER chosen inside the ceiling, never authorization. */
  project: string | null;
  /** Bumped on every open: stale tabs carry the revision they were rendered under. */
  projectRevision: number;
  /** v100: signed in with the identity provider, and when it last checked them (a step-up within 10 minutes needs no password). */
  sso?: { at: number };
  /** Cockpit B2: when a password was last verified on this session (in memory only: a restart forgets it). */
  passwordAt?: number;
  /** Cockpit B2: when the identity provider last re-checked this person on request (a step-up's re-authentication).
   * Only this, or a password, starts a freshness window; an ordinary sign-in never does. In memory only. */
  ssoReauthAt?: number;
  /** Cockpit B2: an explicit provider re-check not yet spent: stands in for ONE step-up (consumed by it). In memory only. */
  ssoNowAt?: number;
  /** Forget: nothing verified before this counts as fresh. */
  freshFloor?: number;
  /** v101: the browser and address it signed in from, for the person to recognise it. */
  agent?: string | null;
  address?: string | null;
  /** Onboarding preview records (arc: repo onboarding, finding 14) —
   * session-held, swept at mint, at most 3, consumed exactly once. */
  onboard?: Map<string, { createOwnerId?: string; nameWithOwner: string; rootIndex: number; target: string; diskUsageKib: number | null; large: boolean; mintedAt: number }>;
  /** When this session last READ the board — the anchor for "since you
   * last looked". Full page loads move it; fragment polls never do. */
  sawBoardAt: number | null;
  /** Fleet chat (v13): drafts and the last reply live HERE and nowhere
   * durable — restart or logout loses them by design (v2 finding 12). */
  chat?: SessionChat;
  /** Editor links (arc 6): the SESSION's half of the activation — "this
   * browser runs on the machine that holds the worktrees" is a statement
   * only the person at the browser can make. Dies with the session. */
  editorLinks?: boolean;
};

export type ChatCandidate = {
  key: string;
  draft: ChatDraft;
  /** Resolved server-side at parse time from the opaque repoId. */
  repoPath: string;
  provider: string;
  approver: string;
  /** Digest of the frozen explicit repo list at turn time — filing
   * re-proves it (v2 new finding 5). */
  ceilingDigest: string;
  createdAt: number;
  state: "pending" | "filing";
};

export type SessionChat = {
  candidates: Map<string, ChatCandidate>;
  lastTurn: { id: number; reply: string | null; staticError: string | null; proposalsDiscarded: boolean } | null;
};

/** One rendered approval form: who saw which digest of which task, once. */
export type ApprovalNonce = {
  name: string;
  taskId: string;
  digest: string;
  expiresAt: number;
};

export type Who = { name: string; via: "cookie"; session: Session; role: "approver" | "viewer"; /** v147: the session's own authority. */ authority: Authority } | { name: string; via: "bearer"; role: "approver" | "viewer"; /** v101: the API token it came with. */ token?: string;
  /** The complete proved API-token authority, retained across body reads. */ principal?: Principal; generation: number };

/** A full session's authority fields when it is made (a password, an identity-provider sign-in, a sign-up or join).
 * The browser-key wave adds the key epoch and hash here. */
export const FULL_SESSION: Pick<Session, "authority" | "localGeneration" | "keyEpoch" | "keyHash"> = Object.freeze({ authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });

/** A caller's authority: a browser session's own, or full for a bearer credential (an API token or a password). */
export function authorityOfWho(who: Who): Authority {
  return who.via === "cookie" ? who.authority : "full";
}

/** The browser session of a caller its route admits only through a browser sign-in (the row's callers or role). */
export function browserCaller(who: Who): Extract<Who, { via: "cookie" }> {
  if (who.via !== "cookie") throw new Error("A browser-only route reached its handler without a browser session.");
  return who;
}

/**
 * v101: browser sessions in memory and in the database (by a hash of the
 * cookie, never the cookie), so a restart signs no one out and a person can
 * see and end their sessions. The in-memory map is the working set; a cookie
 * it hasn't seen is looked up by its hash.
 */
export class PersistentSessions extends Map<string, Session> {
  private readonly ids = new WeakMap<Session, string>();
  private readonly savedAt = new WeakMap<Session, number>();
  constructor(private readonly db: Store) { super(); }
  static hash(id: string): string { return createHash("sha256").update(id, "utf8").digest("hex"); }
  override set(id: string, session: Session): this {
    super.set(id, session);
    this.ids.set(session, id);
    this.savedAt.set(session, Date.now());
    this.db.saveWebSession({ idHash: PersistentSessions.hash(id), account: session.name, csrf: session.csrf, role: session.role, generation: session.generation, createdAt: session.createdAt,
      lastSeen: session.lastSeen, project: session.project, projectRevision: session.projectRevision, ssoAt: session.sso?.at ?? null, agent: session.agent ?? null, address: session.address ?? null,
      authority: session.authority, localGeneration: session.localGeneration, keyEpoch: session.keyEpoch, keyHash: session.keyHash });
    return this;
  }
  override delete(id: string): boolean {
    this.db.dropWebSession(PersistentSessions.hash(id));
    return super.delete(id);
  }
  /**
   * Keep a changed session (its project, its provider check); `seen` only once a minute. Only ever an update: a session
   * ended elsewhere (another process, Sessions) is dropped here, never written back by its cached copy (live terminals
   * review, rounds 2–3, finding 1).
   */
  persist(session: Session, seen = false): void {
    const id = this.ids.get(session);
    if (id === undefined || (seen && Date.now() - (this.savedAt.get(session) ?? 0) < 60_000)) return;
    this.savedAt.set(session, Date.now());
    if (!this.db.updateWebSession({ idHash: PersistentSessions.hash(id), lastSeen: session.lastSeen, project: session.project, projectRevision: session.projectRevision, ssoAt: session.sso?.at ?? null })) super.delete(id);
  }
  // Ordinary saves must never rebind a session. Only the password-proved reconnect may
  // replace the exact pair it started with, and readers must keep the same session object.
  replaceBrowserKey(session: Session, next: Pick<Session, "keyEpoch" | "keyHash">, now: number): boolean {
    const hash = this.hashOf(session);
    if (hash === null || !this.holds(session) || session.authority !== "full" || session.localGeneration !== null
      || !sessionWithinLifetime(session, now) || next.keyEpoch === null || next.keyHash === null) return false;
    const result = this.db.handle.prepare(`
      UPDATE web_session SET key_epoch = ?, key_hash = ?, last_seen = MAX(last_seen, ?)
      WHERE id_hash = ? AND account = ? AND csrf = ? AND role = ? AND generation = ?
        AND authority = 'full' AND local_generation IS NULL AND created_at = ?
        AND last_seen >= ? AND created_at >= ? AND key_epoch IS ? AND key_hash IS ?
        AND EXISTS (SELECT 1 FROM approver WHERE name = web_session.account AND revoked_at IS NULL
                    AND generation = web_session.generation AND role = web_session.role AND password_set = 1)
    `).run(next.keyEpoch, next.keyHash, now, hash, session.name, session.csrf, session.role, session.generation,
      session.createdAt, now - SESSION_IDLE_MS, now - SESSION_ABSOLUTE_MS, session.keyEpoch, session.keyHash);
    if (Number(result.changes) !== 1) return false;
    session.keyEpoch = next.keyEpoch;
    session.keyHash = next.keyHash;
    session.lastSeen = Math.max(session.lastSeen, now);
    return true;
  }
  /** Whether this exact session is still saved in the database (ended from another process, it isn't): read at the act. */
  savedNow(session: Session): boolean { const hash = this.hashOf(session); return hash !== null && resultReaderOf(this.db).webSession(hash) !== null; }
  /** Whether this cookie's session is still saved (one ended in another process is not). */
  stillSaved(id: string): boolean { return resultReaderOf(this.db).webSession(PersistentSessions.hash(id)) !== null; }
  /** A cookie from before a restart, if its session is still kept. */
  load(id: string): Session | null {
    const row = resultReaderOf(this.db).webSession(PersistentSessions.hash(id));
    if (row === null) return null;
    const session: Session = { name: row.account, csrf: row.csrf, role: row.role, generation: row.generation, createdAt: row.createdAt, lastSeen: row.lastSeen, sawBoardAt: null,
      project: row.project, projectRevision: row.projectRevision, agent: row.agent, address: row.address, ...(row.ssoAt === null ? {} : { sso: { at: row.ssoAt } }),
      authority: row.authority, localGeneration: row.localGeneration, keyEpoch: row.keyEpoch, keyHash: row.keyHash };
    super.set(id, session);
    this.ids.set(session, id);
    this.savedAt.set(session, Date.now());
    return session;
  }
  /** End one session by its kept hash (from the Sessions page). */
  endByHash(idHash: string): void {
    for (const id of [...this.keys()]) if (PersistentSessions.hash(id) === idHash) super.delete(id);
    this.db.dropWebSession(idHash);
  }
  /** Whether this exact session is still signed in here (not signed out, ended from Sessions, expired or replaced). */
  holds(session: Session): boolean { const id = this.ids.get(session); return id !== undefined && super.get(id) === session; }
  hashOf(session: Session): string | null { const id = this.ids.get(session); return id === undefined ? null : PersistentSessions.hash(id); }
}

/** The console's server, and the one-time sign-in link `up` opens: a path on this server, or null for no such approver.
 * closeCoding starts the coding shutdown on its own, ahead of the rest of a stop; close() awaits the same promise. */
export type DecisionServer = Server & { mintSignInLink(account: string): string | null; mintLocalLink(): string | null; readonly keyEpoch: string; closeCoding(): Promise<void> };
/** A one-time sign-in link as the console holds it (only a hash of its code is the key): a full one for an account,
 * bound to the account's generation when minted (a password changed or reset since ends it), or a local owner's
 * (easy-start C4), bound to local mode's generation and the owner's account generation when minted. */
export type SignInLink =
  | { kind: "full"; account: string; accountGeneration: number; expires: number }
  | { kind: "local-owner"; account: string; localGeneration: number; accountGeneration: number; expires: number };
  // v100: sign-in with the identity provider. A visit waits for the provider (15 minutes); a hand-off
  // carries the proved person from the callback (reached from the provider's site, so without the
  // Strict session cookie) to /login/sso/finish on this site (a minute).
  export type SsoIntent = "sign-in" | "reauth" | "link";
