/**
 * The remote run this code is inside (runOperateAs in operate.ts), if any. A leaf module so the credential
 * checks every command reaches (scope.ts) can honour it without importing the command table.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { currentActor } from "./actor.js";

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

const byToken = new AsyncLocalStorage<true>();

/** Answer a console request that came with a token or a password in its header (serve.ts), not a signed-in browser. */
export function asTokenRequest<T>(fn: () => T): T {
  return byToken.run(true, fn);
}

/** Whether what is being written now comes from a program: a remote session, or a console request with a token. Whoever's sign-in
 * it holds, its words aren't that person's own. */
export const remoteWords = (): boolean => activeRemote() !== null || byToken.getStore() === true;

/** Whether a note to a task's agent, or with an answer to its question, comes from outside: a program, or Grok. The Lead's own is its
 * ordinary work on a plan its person already approved; the plans it writes are marked where they are filed. */
export const noteFromOutside = (): boolean => remoteWords() || currentActor()?.grok === true;
