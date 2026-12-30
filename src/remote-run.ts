/**
 * The remote run this code is inside (runOperateAs in operate.ts), if any. A leaf module so the credential
 * checks every command reaches (scope.ts) can honour it without importing the command table.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { currentActor, draftedFor, noteAuthor, withActor } from "./actor.js";

/** A principal re-proved against the store for one remote run. */
export type RemoteRun = {
  readonly account: string;
  /** Recheck the exact credential and project limits at every observation, including after a wait. */
  readonly reader?: () => import("./observe-cli.js").Reader | null;
  readonly scope: "read" | "act";
  readonly tokenName: string;
  readonly source: "api" | "mcp";
  /** What credential lookups hand back for this person in place of a password: unguessable, this run only. */
  readonly secret: string;
  /** Whether the person may use `repo` now (their token's projects and their account's current access). */
  readonly allows: (repo: string | null) => boolean;
  /** The projects listings and task references may disclose (remoteLensOf); null shows every project. */
  readonly lens: readonly string[] | null;
  /** Called with the task a remote `task add` filed (or replayed), so its action history names it. */
  readonly noteTask: (taskId: string) => void;
  /** Files the caller sent, keyed by the argument that names them. Nothing else is read for input. */
  readonly files: Readonly<Record<string, string>>;
};

const running = new AsyncLocalStorage<RemoteRun>();

/** The remote run this code is inside, or null for every local command. */
export function activeRemote(): RemoteRun | null {
  return running.getStore() ?? null;
}

export function withRemote<T>(run: RemoteRun, fn: () => T): T {
  return running.run(run, fn);
}

const byToken = new AsyncLocalStorage<{ bearer: boolean; account: string | undefined }>();

// Protocol adapters authenticate inside the handler. Its continuations share this request's slot even across body reads.
export async function withRequestAuthor<T>(fn: () => T): Promise<Awaited<T>> {
  const request = { bearer: false, account: undefined as string | undefined };
  try {
    return await byToken.run(request, fn);
  } finally {
    request.bearer = false;
    request.account = undefined;
  }
}

// Keep the server's folder restrictions, but never lend the caller's identity to independent work.
export function detachedWork<T>(work: () => T): T {
  return byToken.exit(() => running.exit(() => withActor(null, work)));
}

export function markBearer(account: string): void {
  const request = byToken.getStore();
  if (request) {
    request.bearer = true;
    request.account = account;
  }
}

/** Answer a console request that came with a token or a password in its header (serve.ts), not a signed-in browser. */
export function asTokenRequest<T>(fn: () => T, account?: string): T {
  return byToken.run({ bearer: true, account }, fn);
}

/** Whether what is being written now comes from a program: a remote session, or a console request with a token. Whoever's sign-in
 * it holds, its words aren't that person's own. */
export const remoteWords = (): boolean => activeRemote() !== null || byToken.getStore()?.bearer === true;

const tokenAccount = () => activeRemote()?.account ?? byToken.getStore()?.account;

export function programSender(): string | null {
  const account = tokenAccount();
  return account === undefined ? null : draftedFor(account, "program", false);
}

// Generated system notes and imported comments can be written during a request, too.
export function requestAuthor(author: string): string {
  const account = tokenAccount();
  return remoteWords() && (account === undefined || account === author) ? draftedFor(author, "program", false) : author;
}

// A real account can itself be called "lead for ..." or end in ", confirmed".
export function steeringAuthor(author: string): string {
  const sender = programSender();
  if (sender !== null) return sender;
  return noteAuthor(author, currentActor(), remoteWords());
}

/** Whether a note to a task's agent, or with an answer to its question, comes from outside: a program, or Grok. The Lead's own is its
 * ordinary work on a plan its person already approved; the plans it writes are marked where they are filed. */
export const noteFromOutside = (): boolean => remoteWords() || currentActor()?.grok === true;
