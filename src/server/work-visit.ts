/** Admission and delivery stay with the console. Only the immutable read runs on a worker. */
import { setTimeout as delay } from "node:timers/promises";
import type { BuildDecideDeckInput } from "../decide-deck.js";
import { EngineError } from "../engine-service.js";
import { ReadExecutorError, ReadQueueFull } from "../read-executor.js";
import { withWorkReads } from "../work-reads.js";
import { WorkIndexCursorError } from "../work-index.js";
import { SNAPSHOT_MAX_AGE_MS, type SnapshotJob, type WorkSnapshot } from "../work-snapshots.js";
import { parseWorkspaceRevision } from "../workspace-revision.js";
import type { HandlerContext } from "./handler-context.js";
import { blockedProjectAsks } from "./home-asks.js";
import { html } from "../html.js";
import { respond } from "./http.js";
import { requestContext } from "./request-context.js";
import type { ServerRuntime } from "./runtime.js";
import { readWork, type AskInputs, type WorkRead, type WorkResult } from "./work-read.js";

export function askInputs(runtime: ServerRuntime, name: string, project: string | null, now: Date): AskInputs {
  return {
    name, phone: false, managed: runtime.managedRepos(), flows: runtime.consoleProjects(),
    steps: runtime.firstRunStepsNow(now, runtime.workReader !== null),
    blocked: blockedProjectAsks(runtime.store, project, !runtime.restricted(), runtime.blockedProjectVisible),
  };
}

/** `overtaken`: other changes may have landed while this fresh read ran. Its clock limits and its projects must still stand. */
export function snapshotStands(runtime: Pick<ServerRuntime, "clock"> & Partial<Pick<ServerRuntime, "workRevision">>, value: WorkSnapshot, overtaken = false): boolean {
  if (!runtime.workRevision) return false;
  const at = runtime.clock().getTime(), read = Date.parse(value.now);
  // A runner is alive through the exact millisecond of its liveness endpoint. A direct, uncached read
  // AT that instant can answer only at the very same instant. Never reuse an earlier read at its expiry.
  const exactEndpoint = read === value.expiresAt && at === read;
  return at >= read && at - read <= SNAPSHOT_MAX_AGE_MS && (at < value.expiresAt || exactEndpoint)
    && runtime.workRevision.placement() === value.placement && (overtaken || runtime.workRevision.current() === value.revision);
}

/** A person opening a page, not the app reading for itself. Browsers leave Sec-Fetch-Dest out over plain HTTP to another
 * machine; Accept then tells the two apart. */
function opensPage(ctx: HandlerContext): boolean {
  const { "sec-fetch-dest": dest, accept } = ctx.request.headers;
  return dest === "document" || (dest === undefined && accept?.includes("text/html") === true);
}

/** Retry a moved read or a full queue. The last attempt is still uncached, on the same bounded pool. Rows and Deck have
 * never opted into chrome's one-revision lag; a page a person opens may be overtaken only on its last attempt, so a
 * busy workspace still opens. A rejected job is not a request to try another execution path. */
export async function workVisit<T>(runtime: Pick<ServerRuntime, "store" | "clock" | "liveCeiling" | "workAccess" | "managedRepos">
    & Partial<Pick<ServerRuntime, "workReader" | "workRevision" | "workSnapshots" | "identities">>, ctx: HandlerContext | null, make: (now: Date) => WorkRead,
  deliver: (result: WorkResult, snapshot?: object) => T, preview?: BuildDecideDeckInput["planAuthPreview"], deviceProof?: () => void): Promise<T | null> {
  const { store, workReader, clock } = runtime;
  const response = ctx?.response;
  const prove: (() => boolean | void) | undefined = ctx?.proveWork ?? deviceProof;
  const controller = new AbortController();
  const abort = () => controller.abort();
  response?.once("close", abort);
  let snapshot: object | undefined;
  let ready: WorkResult | undefined;
  try {
    const started = ctx?.now ?? clock();
    const initial = make(started);
    if (!workReader) {
      // A file-backed console always supplies a reader. Only isolated tests can omit it for a file.
      if (process.env["VITEST"] === undefined && !store.isDemo() && store.databaseFile() !== null)
        throw new ReadExecutorError("No reader for this console.");
      if (prove?.() === false) return null;
      ready = initial.kind === "list" && initial.rows ? withWorkReads(() => readWork(store, started, initial)) : readWork(store, started, initial);
      if (ready.kind === "previews" && initial.kind === "deck" && preview) {
        const previews = new Map(ready.plans.map(id => [id, preview(id)]));
        ready = readWork(store, started, { ...initial, previews });
      }
      const facts = requestContext.getStore();
      if (facts && ready.kind === "list" && ready.counts) facts.workCounts = ready.counts;
      if (facts && (ready.kind === "order" || ready.kind === "list") && ready.crew) facts.workCrew = ready.crew;
    } else {
      if (!prove) throw new ReadExecutorError("Missing Work admission.");
      const scope = (work: WorkRead) => JSON.stringify([runtime.liveCeiling(), work.access, runtime.managedRepos(),
        work.kind === "list" ? [work.role, work.projectScoped, work.operator, work.localOwner] : work.kind === "deck" ? work.viewer : null]);
      const admitted = scope(initial);
      const authorize = (work: WorkRead) => {
        if (scope(work) !== admitted) throw new EngineError("standing_revoked", "Your access changed. Sign in again.");
      };
      // Preserve a failed job until its caller has been re-proved as well. A scope change wins over a cursor error.
      const read = async (job: SnapshotJob) => {
        for (let retry = 0; ; retry++) {
          try { return await workReader.snapshot(job, controller.signal); }
          catch (error) {
            if (!(error instanceof ReadQueueFull) || retry === 2) return { error };
            // Let queued requests finish or disconnect. Never add to a full queue or read locally.
            await delay(25 * (retry + 1), undefined, { signal: controller.signal });
          }
        }
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        const now = attempt === 0 ? started : clock();
        const work = attempt === 0 ? initial : make(now);
        if (attempt > 0) authorize(work);
        const chrome = work.kind === "list" ? work.crew !== null : work.kind === "order" && !work.fragment;
        const job: SnapshotJob = { now: now.toISOString(), work, pages: [],
          chrome: chrome && work.kind !== "deck" ? { actor: work.access.viewer ?? "", access: work.access, projects: work.projects, evidenceRoot: work.evidenceRoot } : null };
        // Only a normal display list can be kept. The key includes the exact normalized query, chrome,
        // viewer and project inputs. Never share receipt, task, result, dispatch or approval reads.
        const list = attempt < 2 && ctx && runtime.identities
          && !["request", "task", "result"].some(name => ctx.url.searchParams.has(name))
          ? runtime.workSnapshots?.beginList(job, [admitted, runtime.identities.generation(), ctx.who.name, ctx.who.via,
              ctx.who.via === "cookie" ? [ctx.who.session.generation, ctx.who.session.projectRevision, ctx.who.authority]
                : [ctx.who.generation, ctx.who.principal?.tokenId]], () => workReader.dataVersion())
          : null;
        const validate = (answer: WorkSnapshot | { error: unknown }): WorkSnapshot | "moved" | null => {
          if (response?.destroyed || response?.writableEnded || prove() === false) return null;
          const current = make(now);
          authorize(current);
          if ("error" in answer) throw answer.error;
          // Non-authority inputs (e.g. the first-run checklist) can change independently of the SQL revision.
          if (answer.now !== (list?.hit?.now ?? job.now) || JSON.stringify(current) !== JSON.stringify(work)) return "moved";
          // A page a person opens only: the app's own reads try again by themselves, and the phone stamps its rows from the live store to guard Archive, so its rows must be current.
          if (!snapshotStands(runtime, answer, attempt === 2 && work.kind !== "deck" && ctx?.who.via === "cookie" && opensPage(ctx))) return "moved";
          // A fresh read is one consistent transaction: serve it even if unrelated commits landed while it ran, as an
          // in-process read always did. Only an answer kept from an earlier visit must still be current (keep() refuses
          // to keep a read that a commit overtook, so a possibly older answer is served once, never reused).
          return list?.hit && !list.current() ? "moved" : answer;
        };
        let answer = validate(list?.hit ?? await read(job));
        if (answer === null) return null;
        if (answer === "moved") continue;
        if (answer.work?.kind === "previews" && work.kind === "deck" && preview) {
          const previous = answer;
          const ids = answer.work.plans;
          const previews = new Map(ids.map(id => [id, preview(id)]));
          answer = validate(await read({ ...job, work: { ...work, previews } }));
          if (answer === null) return null;
          if (answer === "moved" || !snapshotStands(runtime, previous)) continue;
          if (ids.some(id => JSON.stringify(preview(id)) !== JSON.stringify(previews.get(id)))) continue;
        }
        const result = answer.work;
        if (!result || result.kind !== work.kind) throw new ReadExecutorError("Incomplete Work read.");
        if ((result.kind === "list" && !result.rows) || (result.kind === "order" && !result.fragment)) {
          const facts = requestContext.getStore();
          const counts = result.kind === "list" ? result.counts : answer.counts;
          if (!facts || !counts || (chrome && !answer.summary) || (work.kind !== "deck" && work.crew !== null && !result.crew)) throw new ReadExecutorError("Incomplete Work chrome.");
          facts.workCounts = counts;
          if (result.crew) facts.workCrew = result.crew;
          if (answer.summary) facts.workSummary = answer.summary;
          const priorRev = parseWorkspaceRevision(facts.liveRevision);
          const answerRev = parseWorkspaceRevision(answer.revision);
          if (priorRev === null || (answerRev !== null && answerRev < priorRev)) facts.liveRevision = answer.revision;
        }
        list?.keep?.(answer);
        snapshot = list?.identity;
        if (answer.firstBuiltAt !== undefined) store.recordInstallationFact("first-success-at", answer.firstBuiltAt, now);
        ready = result;
        break;
      }
    }
    if (!ready || ready.kind === "previews") throw new ReadExecutorError("Work changed while reading.");
  } catch (error) {
    if (response?.destroyed || response?.writableEnded) return null;
    const cursor = error instanceof WorkIndexCursorError;
    const denied = error instanceof EngineError;
    const message = cursor ? "This task page has expired. Open the first page." : denied ? error.message : "Work is unavailable. Try again shortly.";
    if (!response) throw denied ? error : new EngineError(cursor ? "invalid_cursor" : "unavailable", message);
    if (!cursor && !denied) {
      console.error(`work: couldn't be read: ${error instanceof Error ? error.message : String(error)}`);
      response.setHeader("Retry-After", "1");
      // A person opening the page gets words and another try, never the app's JSON.
      if (ctx && opensPage(ctx)) {
        response.setHeader("Refresh", "2");
        respond(response, 503, "text/html; charset=utf-8", html`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Work is busy</title><h1>Work is busy</h1><p>Trying again in a moment.</p></html>`);
        return null;
      }
    }
    respond(response, cursor ? 400 : denied ? 403 : 503, "application/json", JSON.stringify({ error: message }));
    return null;
  } finally {
    response?.off("close", abort);
  }
  // No waits between the last proof and synchronous delivery. Never retry a handler or a write.
  return deliver(ready, snapshot);
}
