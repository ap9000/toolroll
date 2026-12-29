/**
 * Off-loop worker thread for Lead code reading (lead-code-off-loop.ts):
 * opens its own no-migrate database connection per job, re-proves the approver
 * and project access, runs hardened async git commands with AbortSignal so a
 * turn stop immediately kills the git child process group and cleans up views,
 * and posts back the LeadToolResult.
 */
import { parentPort } from "node:worker_threads";
import { hasCodeReadAccess, runLeadCodeCall, type LeadCodeCall, type PinnedRecordHint } from "./lead-code.js";
import type { LeadToolResult } from "./lead-tools.js";
import { verifyApproverStanding } from "./principal.js";
import { openStoreNoMigrate, type Store } from "./store.js";

export type LeadCodeWorkerJob = {
  databaseFile: string | null;
  approver: {
    name: string;
    generation: number;
    repos: readonly string[];
  };
  repo: string;
  call: LeadCodeCall;
  pinnedHint?: PinnedRecordHint | undefined;
  timeoutMs?: number | undefined;
  regexTimeoutMs?: number | undefined;
};

export type LeadCodeParentMessage =
  | { type: "run"; id: number; job: LeadCodeWorkerJob }
  | { type: "cancel"; id: number };

export type LeadCodeWorkerMessage =
  | { type: "child"; id: number; pid: number }
  | { type: "child-exit"; id: number; pid: number }
  | { type: "result"; id: number; result: LeadToolResult }
  | { type: "cancelled"; id: number };

const port = parentPort;
if (port === null) {
  throw new Error("lead-code-thread must run inside a worker thread");
}
const channel = port;

const controllers = new Map<number, AbortController>();

async function executeJob(id: number, job: LeadCodeWorkerJob): Promise<void> {
  const controller = new AbortController();
  controllers.set(id, controller);
  const post = (msg: LeadCodeWorkerMessage): void => {
    channel.postMessage(msg);
  };
  let store: Store | null = null;
  try {
    let result: LeadToolResult;
    if (job.databaseFile !== null) {
      const opened = openStoreNoMigrate(job.databaseFile);
      if (!opened.ok) {
        result = { ok: false, message: "Could not read the project database." };
      } else {
        store = opened.store;
        const proved = verifyApproverStanding(store, job.approver.name, job.approver.generation, job.approver.repos);
        if (!proved.ok || !hasCodeReadAccess(store, proved.who, job.repo)) {
          result = { ok: false, message: "not found" };
        } else {
          result = await runLeadCodeCall(
            { store, who: proved.who, repo: job.repo },
            job.call,
            {
              ...(job.timeoutMs === undefined ? {} : { timeoutMs: job.timeoutMs }),
              ...(job.regexTimeoutMs === undefined ? {} : { regexTimeoutMs: job.regexTimeoutMs }),
              signal: controller.signal,
              onChildSpawn: pid => post({ type: "child", id, pid }),
              onChildExit: pid => post({ type: "child-exit", id, pid }),
            },
          );
        }
      }
    } else {
      result = await runLeadCodeCall(
        { store: null, repo: job.repo, pinnedHint: job.pinnedHint ?? { recordedBranch: null, remoteSha: null } },
        job.call,
        {
          ...(job.timeoutMs === undefined ? {} : { timeoutMs: job.timeoutMs }),
          ...(job.regexTimeoutMs === undefined ? {} : { regexTimeoutMs: job.regexTimeoutMs }),
          signal: controller.signal,
          onChildSpawn: pid => post({ type: "child", id, pid }),
          onChildExit: pid => post({ type: "child-exit", id, pid }),
        },
      );
    }
    if (controller.signal.aborted) {
      post({ type: "cancelled", id });
    } else {
      post({ type: "result", id, result });
    }
  } catch {
    if (controller.signal.aborted) {
      post({ type: "cancelled", id });
    } else {
      post({ type: "result", id, result: { ok: false, message: "That code read failed." } });
    }
  } finally {
    controllers.delete(id);
    if (store !== null) {
      try { store.close(); } catch { /* ignore */ }
    }
  }
}

port.on("message", (msg: LeadCodeParentMessage) => {
  if (msg.type === "cancel") {
    const running = controllers.get(msg.id);
    // Already over, or never begun: nothing of it is left to wait for.
    if (running === undefined) channel.postMessage({ type: "cancelled", id: msg.id } satisfies LeadCodeWorkerMessage);
    else running.abort();
    return;
  }
  if (msg.type === "run") {
    void executeJob(msg.id, msg.job);
  }
});
