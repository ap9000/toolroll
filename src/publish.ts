/**
 * Publication (§M4): built work becomes a pushed branch and a pull request,
 * under a grant whose every term was shown before the yes, through a durable
 * intent that survives any crash between "done" and "opened".
 *
 * Two external writes, two named capabilities. Pushing a branch and opening
 * a PR hurt differently, so `push-branch` and `open-pr` are granted
 * separately, with the exact GitHub repository, remote, allowed head
 * prefix, and base branch fixed at grant time — the worker re-proves all of
 * them at publish time, because a grant revoked overnight must stop the
 * morning's pushes.
 *
 * The push names the exact SHA the fenced completion accepted —
 * `git push <remote> <sha>:refs/heads/<head>` — never "whatever the branch
 * points at now". The PR is adopt-or-create: the worker first asks GitHub
 * for an open PR on that head and adopts it, so a crash after `pr create`
 * and before the record lands cannot mint a twin. The body is generated
 * only from durable state (task, scope, run record, answered decisions),
 * with the agent's prose fenced in a quote block so `Fixes #…` or an
 * @-mention in its conclusion cannot acquire GitHub semantics.
 */

import { flexibleMergeRefusal } from "./agent-thread/guards.js";
import { createHash } from "node:crypto";
import { protectedPublicationHold } from "./result-completion.js";
import { fastPublishProblem } from "./fast-start.js";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run as execRun, type ExecResult, type RunOptions } from "./exec.js";
import { summarizeChecks } from "./pulls.js";
import type { Publication, PublicationGrant, Store } from "./store.js";
import { parseCiRollup, recordCiChecks, releasePublication, mergeIntentRecoveryHeld, settleObservedMergeIntent } from "./store.js";
import { headWithin } from "./names.js";
import { withoutKeys } from "./secret-shapes.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";

const BODY_TEMPLATE_VERSION = 2;
/** After this many failed attempts a publication stops retrying and pages instead. */
export const MAX_PUBLISH_ATTEMPTS = 5;
const EXEC_TIMEOUT_MS = 60_000;

/**
 * The one grant lookup for a task's publication: its project is the task's repo, and that project's live grant
 * governs it. The publisher, Complete → pull request and a flow's Pull request zone all ask here, so none of them
 * can judge a publication by another project's grant. `fallback`: the repo to assume for a task with none recorded.
 */
export function publicationGrantOf(store: Store, taskRef: number, fallback: string | null = null): { repo: string | null; grant: PublicationGrant | null } {
  const repo = store.refById(taskRef)?.repo ?? fallback;
  return { repo, grant: repo === null ? null : store.publicationGrantFor(repo) };
}

export type PublishExec = (
  file: string,
  args: readonly string[],
  options?: RunOptions,
) => Promise<ExecResult>;

/** The grant's terms, in the words the approver must be shown before agreeing. */
export function describePublicationGrant(grant: {
  repo: string;
  githubRepo: string;
  remote: string;
  headPrefix: string;
  base: string;
  capabilities: readonly string[];
  selector: "ours" | "all";
  draft: boolean;
}): string[] {
  return [
    `  repo         ${grant.repo}`,
    `  github       ${grant.githubRepo}`,
    `  remote       ${grant.remote}`,
    `  may push     branches under ${grant.headPrefix} — nothing else, ever`,
    `  base         PRs target ${grant.base}`,
    `  capabilities ${grant.capabilities.join(", ")}`,
    `  tasks        ${grant.selector === "ours" ? "only tasks Toolroll created or was given" : "any task"}`,
    `  mode         ${grant.draft ? "draft PRs" : "ready-for-review PRs"}`,
  ];
}

/**
 * The PR body, from durable state only — the same rows produce the same
 * bytes after any crash, which is what lets the intent carry a hash of it.
 */
/** One line of untrusted prose, kept inline: newlines flatten so no agent
 * text can START a Markdown line and gain semantics (audit IV-9) —
 * `Closes #123` at line start closes; mid-sentence it is words. */
function mdInline(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

/** Untrusted multi-line prose as an INDENTED code block: backticks cannot
 * terminate indentation, so no conclusion escapes its quoting (audit IV-9). */
function mdIndented(text: string): string[] {
  return text.replace(/\r\n?/g, "\n").split("\n").map(line => `    ${line}`);
}

export function publicationBody(store: Store, publication: Publication): string {
  const run = store.getRun(publication.run);
  const taskId = store.externalIdFor(publication.taskRef) ?? "?";
  const task = taskId === "?" ? null : store.getTask(taskId);
  const scope = taskId === "?" ? null : store.getScope(taskId);
  const answers = store.answersFor(publication.run);

  const lines: string[] = [
    `## ${mdInline(task?.title ?? taskId)}`,
    "",
    ...(scope === null ? [] : [`**Goal:** ${mdInline(scope.goal)}`, ""]),
    `Built unattended by Toolroll (task \`${taskId}\`, run #${publication.run}).`,
    `Base \`${run?.baseRevision ?? "?"}\` → head \`${publication.headSha}\`.`,
  ];

  if (answers.length > 0) {
    lines.push("", "**Decisions a person answered along the way:**");
    for (const answer of answers) {
      lines.push(
        `- ${mdInline(answer.decision.question)} → **${mdInline(answer.choice)}** (${mdInline(answer.decision.answeredBy ?? "?")})`,
      );
    }
  }

  // The agent's own words ride INDENTED: an indented code block has no
  // terminator an agent's text could supply, so prose stays prose.
  if (run?.handoff !== null && run?.handoff !== undefined) {
    lines.push("", "**The agent's conclusion, quoted:**", "", ...mdIndented(run.handoff));
  }

  lines.push("", `*Template v${BODY_TEMPLATE_VERSION} — generated from run records, reproducible.*`);
  return withoutKeys(lines.join("\n"));
}

export function bodyHashOf(body: string): string {
  return createHash("sha256").update(`v${BODY_TEMPLATE_VERSION}\n${body}`, "utf8").digest("hex");
}

export type PublishReport = {
  pushed: number;
  opened: number;
  adopted: number;
  failed: number;
  problems: string[];
};

/**
 * One pass over everything owed. Each phase re-proves the grant and moves
 * exactly one durable state — a crash at any point leaves a row the next
 * pass picks up where this one stopped.
 */
export async function publishPass(
  store: Store,
  options: {
    repo: string;
    clock?: () => Date;
    exec?: PublishExec;
    /** v102: where the builds' sealed diffs live, to hold a branch that changed protected files on a one-person approval. */
    evidenceRoot: string;
  },
): Promise<PublishReport> {
  const clock = options.clock ?? (() => new Date());
  const exec = options.exec ?? execRun;
  const report: PublishReport = { pushed: 0, opened: 0, adopted: 0, failed: 0, problems: [] };

  for (const publication of store.pendingPublications()) {
    // The secret gate (audit IV-7): a run whose accepted diff carried a
    // high-confidence secret shape publishes NOTHING — pushing the branch
    // would hand the credential to the remote. Fail closed, say why once,
    // and leave the person to rewrite the branch and requeue.
    if (store.hasRedactedTerminalDiff(publication.run)) {
      concede(store, publication, "the accepted diff carries a detected secret — rewrite the branch before anything publishes", report, clock);
      continue;
    }
    // Each project's watch publishes its own project's work: the push runs in
    // that checkout, under that project's grant. Another project's pass must
    // not touch it — judging it by the wrong grant once recorded "no live
    // grant" errors until it gave up, while its own pass opened the PR.
    // The grant is re-read per publication, live: revocation is immediate,
    // and an intent created under a grant that has since died goes nowhere.
    const { repo, grant } = publicationGrantOf(store, publication.taskRef, options.repo);
    if (repo !== options.repo) continue;
    const verdict = permitsPublication(grant, publication);
    if (!verdict.ok) {
      report.problems.push(`publication ${publication.id}: ${verdict.message}`);
      const attempts = store.recordPublicationError(publication.id, verdict.message, clock());
      if (attempts >= MAX_PUBLISH_ATTEMPTS) concede(store, publication, verdict.message, report, clock);
      continue;
    }

    // v102: separation of duties holds the push itself (so no PR and no merge follow) until a second person
    // has seen a result that changed protected files on a one-person approval.
    if (publication.state === "intended") {
      const held = protectedPublicationHold(store, publication.run, options.evidenceRoot);
      if (held !== null) { report.problems.push(`publication ${publication.id}: ${held}`); continue; }
      // A fast start waits for a person's Accept, and for a change that stayed small (fast-start.ts).
      const fastTask = store.externalIdFor(publication.taskRef);
      const fast = fastTask === null ? null : fastPublishProblem(store, fastTask, publication.run);
      if (fast !== null) { report.problems.push(`publication ${publication.id}: held: ${fast}`); continue; }
    }

    if (publication.state === "intended") {
      // The exact SHA to the exact ref. A branch that moved since completion
      // is not what was accepted, and this push cannot be talked into it.
      // The project's own hooks run at a push, and a build can write what they start.
      const push = await exec(
        "git",
        ["push", publication.remote, `${publication.headSha}:refs/heads/${publication.head}`],
        { cwd: options.repo, timeoutMs: EXEC_TIMEOUT_MS, omitEnv: ALL_CREDENTIAL_ENV, own: { primary: options.repo } },
      );
      if (push.code !== 0) {
        const why = push.notFound ? "git is not on PATH" : firstLine(push.stderr) || `git push exited ${push.code}`;
        const attempts = store.recordPublicationError(publication.id, why, clock());
        report.problems.push(`publication ${publication.id}: ${why}`);
        if (attempts >= MAX_PUBLISH_ATTEMPTS) concede(store, publication, why, report, clock);
        continue;
      }
      store.markPublicationPushed(publication.id, clock());
      report.pushed++;
      publication.state = "pushed";
    }

    if (publication.state === "pushed") {
      const outcome = await openOrAdopt(store, publication, exec, clock);
      if (!outcome.ok) {
        const attempts = store.recordPublicationError(publication.id, outcome.why, clock());
        report.problems.push(`publication ${publication.id}: ${outcome.why}`);
        if (attempts >= MAX_PUBLISH_ATTEMPTS) concede(store, publication, outcome.why, report, clock);
        continue;
      }
      if (outcome.adopted) report.adopted++;
      else report.opened++;
    }
  }

  return report;
}

/** Why a publication may not proceed — checked against the whole grant, per phase. */
export function permitsPublication(
  grant: PublicationGrant | null,
  publication: Pick<Publication, "githubRepo" | "remote" | "base" | "head" | "state">,
): { ok: true } | { ok: false; message: string } {
  if (grant === null) return { ok: false, message: "no live publication grant — nothing may be pushed" };
  if (grant.githubRepo !== publication.githubRepo || grant.remote !== publication.remote || grant.base !== publication.base) {
    return { ok: false, message: "the intent's terms no longer match the live grant" };
  }
  if (!headWithin(publication.head, grant.headPrefix)) {
    return { ok: false, message: `head ${publication.head} is outside the granted prefix ${grant.headPrefix}` };
  }
  const needs = publication.state === "intended" ? "push-branch" : "open-pr";
  if (!grant.capabilities.includes(needs as PublicationGrant["capabilities"][number])) {
    return { ok: false, message: `the grant does not include ${needs}` };
  }
  return { ok: true };
}

async function openOrAdopt(
  store: Store,
  publication: Publication,
  exec: PublishExec,
  clock: () => Date,
): Promise<{ ok: true; adopted: boolean } | { ok: false; why: string }> {
  // Adopt first: a PR this head already has — whoever opened it, including
  // a crashed earlier attempt — is the PR. Creating a second would be the
  // duplicate the durable intent exists to prevent.
  const listed = await exec(
    "gh",
    [
      "pr", "list",
      "--repo", publication.githubRepo,
      "--head", publication.head,
      // The base filter (merge-grant finding 21): a same-head PR aimed at
      // a DIFFERENT base is not this publication's PR and must never be
      // adopted under authority granted for another branch.
      "--base", publication.base,
      "--state", "open",
      "--json", "number,url",
    ],
    { timeoutMs: EXEC_TIMEOUT_MS },
  );
  if (listed.code !== 0) {
    return {
      ok: false,
      why: listed.notFound ? "gh is not on PATH" : firstLine(listed.stderr) || `gh pr list exited ${listed.code}`,
    };
  }
  let existing: { number: number; url: string }[];
  try {
    existing = JSON.parse(listed.stdout || "[]") as { number: number; url: string }[];
  } catch {
    return { ok: false, why: "gh pr list said something that is not JSON" };
  }
  const adopted = existing[0];
  if (adopted !== undefined) {
    store.markPublicationOpened(publication.id, adopted.number, adopted.url, clock());
    enqueueOpened(store, publication, adopted.url, clock);
    return { ok: true, adopted: true };
  }

  const body = publicationBody(store, publication);
  const taskId = store.externalIdFor(publication.taskRef) ?? publication.head;
  const title = store.getTask(taskId)?.title ?? taskId;
  // --body-file, not --body: the body quotes an agent and a shell must not
  // meet it. The file lives in a private temp dir for exactly one call.
  const dir = mkdtempSync(join(tmpdir(), "standing-orders-pr-"));
  try {
    const bodyFile = join(dir, "body.md");
    writeFileSync(bodyFile, body, { mode: 0o600 });
    const created = await exec(
      "gh",
      [
        "pr", "create",
        "--repo", publication.githubRepo,
        "--base", publication.base,
        "--head", publication.head,
        "--title", withoutKeys(`${taskId}: ${title}`).slice(0, 200),
        "--body-file", bodyFile,
        ...(publication.draft ? ["--draft"] : []),
      ],
      // Not in the project, where gh would have Git look for changes and start what its settings name.
      { cwd: "/", timeoutMs: EXEC_TIMEOUT_MS, env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" } },
    );
    if (created.code !== 0) {
      return { ok: false, why: firstLine(created.stderr) || `gh pr create exited ${created.code}` };
    }
    const url = firstLine(created.stdout);
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
    if (number === 0) return { ok: false, why: "gh pr create returned no PR URL" };
    store.markPublicationOpened(publication.id, number, url, clock());
    enqueueOpened(store, publication, url, clock);
    return { ok: true, adopted: false };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A publication given up on whose pull request exists anyway — a pass that gave up while another opened it, or a
 * person who opened it by hand: the PR on its exact head and base, carrying its exact commit, is adopted as opened
 * (merged or closed ones too; the next observation records which). Whether one was found.
 */
export async function adoptPublishedPullRequest(store: Store, publication: Publication, exec: PublishExec, clock: () => Date): Promise<boolean> {
  if (publication.state !== "failed") return false;
  const listed = await exec(
    "gh",
    ["pr", "list", "--repo", publication.githubRepo, "--head", publication.head, "--base", publication.base, "--state", "all", "--json", "number,url,headRefOid"],
    { timeoutMs: EXEC_TIMEOUT_MS },
  );
  if (listed.code !== 0) return false;
  let found: { number?: unknown; url?: unknown; headRefOid?: unknown }[];
  try { found = JSON.parse(listed.stdout || "[]") as typeof found; } catch { return false; }
  const pr = Array.isArray(found) ? found.find(one => one.headRefOid === publication.headSha && typeof one.number === "number" && typeof one.url === "string") : undefined;
  if (pr === undefined) return false;
  store.markPublicationOpened(publication.id, pr.number as number, pr.url as string, clock());
  enqueueOpened(store, publication, pr.url as string, clock);
  return true;
}

export type CheckReport = {
  observed: number;
  failing: number;
  resolved: number;
  problems: string[];
  /** Every observation that won its settle, for the pull-request follower (CI revisions, Ready to merge). */
  seen: ObservedPullRequest[];
};

export type ObservedPullRequest = {
  publication: Publication;
  headOid: string;
  state: ReturnType<typeof summarizeChecks>;
  remoteState: "MERGED" | "CLOSED" | null;
  rollup: unknown;
  mergeCommit: string | null;
};

/**
 * Read CI for every PR this control plane opened — structured rollup and the
 * exact head OID, never a command's exit status (finding 18). Episodes are
 * keyed `ci:<pr>:<headOid>`: a red head pages once; the episode resolves
 * when that exact head turns green or a newer commit supersedes it. `none`,
 * `running`, and not-read are never called green — an unread rollup neither
 * pages nor resolves anything.
 */
export async function observeChecks(
  store: Store,
  options: { clock?: () => Date; exec?: PublishExec;
    /** Read only these (the fast pass's waiting pull requests, live-wakeups.md); every one is read exactly as below. */
    publications?: readonly Publication[] },
): Promise<CheckReport> {
  const clock = options.clock ?? (() => new Date());
  const exec = options.exec ?? execRun;
  const report: CheckReport = { observed: 0, failing: 0, resolved: 0, problems: [], seen: [] };

  for (const publication of options.publications ?? store.openedPublications()) {
    if (publication.prNumber === null) continue;
    // The observation generation is RESERVED before the network call
    // (merge grant, findings 20/24): a stalled older response loses its
    // conditional settle, and a loser has NO effects — not the mirror
    // row, not remote_state, not check state, not an episode.
    const generation = store.reserveObservation(publication.githubRepo, publication.prNumber);
    const viewed = await exec(
      "gh",
      [
        "pr", "view", String(publication.prNumber),
        "--repo", publication.githubRepo,
        "--json", "statusCheckRollup,headRefOid,state,mergeCommit,number,url,baseRefName",
      ],
      { timeoutMs: EXEC_TIMEOUT_MS },
    );
    if (viewed.code !== 0) {
      report.problems.push(
        `PR #${publication.prNumber}: not read — ${viewed.notFound ? "gh is not on PATH" : firstLine(viewed.stderr) || `exit ${viewed.code}`}`,
      );
      continue;
    }
    let payload: { statusCheckRollup?: unknown; headRefOid?: unknown; state?: unknown; mergeCommit?: unknown; number?: unknown; url?: unknown; baseRefName?: unknown };
    try {
      payload = JSON.parse(viewed.stdout) as typeof payload;
    } catch {
      report.problems.push(`PR #${publication.prNumber}: not read — gh said something that is not JSON`);
      continue;
    }
    const headOid = typeof payload.headRefOid === "string" ? payload.headRefOid : null;
    if (headOid === null) {
      report.problems.push(`PR #${publication.prNumber}: not read — no head OID in the answer`);
      continue;
    }

    report.observed++;

    // A merged or closed PR leaves the watch (Codex M5-M8 audit, C-6): its
    // remote state is recorded, its episodes resolve, and neither the
    // review queue nor the next observation pass carries it forever.
    const remoteState = typeof payload.state === "string" ? payload.state.toUpperCase() : null;
    const mergeCommit = typeof payload.mergeCommit === "object" && payload.mergeCommit !== null && typeof (payload.mergeCommit as { oid?: unknown }).oid === "string"
      ? (payload.mergeCommit as { oid: string }).oid : null;
    if (remoteState === "MERGED" || remoteState === "CLOSED") {
      const observed = settleObservedMergeIntent(store, publication.id, { githubRepo: publication.githubRepo, prNumber: publication.prNumber, generation, head: headOid,
        base: typeof payload.baseRefName === "string" ? payload.baseRefName : "", url: typeof payload.url === "string" ? payload.url : "", number: typeof payload.number === "number" ? payload.number : 0, state: remoteState }, clock(), payload.statusCheckRollup);
      if (observed.won) { report.resolved += observed.resolved; report.seen.push({ publication, headOid, state: "none", remoteState, rollup: payload.statusCheckRollup, mergeCommit }); }
      continue;
    }

    const state = summarizeChecks(payload.statusCheckRollup);
    // Settled and, when it won, the checks' own timing recorded (v146) in one transaction: a losing generation writes nothing.
    const settled = settleWithChecks(store, { githubRepo: publication.githubRepo, prNumber: publication.prNumber, headSha: headOid, state, generation },
      payload.statusCheckRollup, clock());
    if (!settled.won) {
      // An out-of-order response: a newer observation already spoke.
      // Nothing persists from this one (round-4 findings 24/25).
      report.problems.push(`PR #${publication.prNumber}: superseded observation discarded`);
      continue;
    }
    store.recordPublicationCheckState(publication.id, state, clock());
    report.seen.push({ publication, headOid, state, remoteState: null, rollup: payload.statusCheckRollup, mergeCommit });
    // The episode identity carries the REPOSITORY (audit C-2): PR #55 in
    // repo A and PR #55 in repo B are different worlds, and one's failure
    // must never light the other's repair button.
    const key = `ci:${publication.githubRepo}:${publication.prNumber}:${headOid}`;
    const taskId = store.externalIdFor(publication.taskRef) ?? publication.head;

    if (state === "failing") {
      report.failing++;
      store.transact(() => {
        // Older heads' episodes die with their commits; this head's opens once.
        store.resolveCiEpisodes(publication.githubRepo, publication.prNumber as number, key, clock());
        store.enqueueNotification(
          {
            source: { run: publication.run },
            dedupeKey: key,
            kind: "ci-failing",
            subject: `CI failing: ${taskId} (PR #${publication.prNumber})`,
            body: `${publication.prUrl ?? publication.githubRepo} — head ${headOid.slice(0, 12)} is red.`,
          },
          clock(),
        );
      });
    } else if (state === "passing") {
      report.resolved += store.resolveCiEpisodes(publication.githubRepo, publication.prNumber, null, clock());
    } else {
      // running / none: not good news, not bad news — old episodes for
      // *other* heads still resolve (their commit is gone), this head's
      // verdict stays open.
      store.resolveCiEpisodes(publication.githubRepo, publication.prNumber, key, clock());
    }
  }

  return report;
}

/** Retries are over; say so durably and page a person — silence is the one failure mode ruled out. */
function concede(
  store: Store,
  publication: Publication,
  why: string,
  report: PublishReport,
  clock: () => Date,
): void {
  store.transact(() => {
    store.failPublication(publication.id, clock());
    store.enqueueNotification(
      {
        source: { run: publication.run },
        dedupeKey: `publication:${publication.id}:failed`,
        kind: "publication-failed",
        // A person is needed now (v4 review, finding 6): never a digest.
        pushClass: "attention",
        link: `/r/${publication.run}`,
        subject: `publication of run #${publication.run} gave up`,
        body: `After ${MAX_PUBLISH_ATTEMPTS} attempts: ${why}. The commit ${publication.headSha} is safe locally; nothing was lost, nothing more will be pushed.`,
      },
      clock(),
    );
  });
  report.failed++;
}

function enqueueOpened(store: Store, publication: Publication, url: string, clock: () => Date): void {
  store.enqueueNotification(
    {
      source: { run: publication.run },
      dedupeKey: `publication:${publication.id}:opened`,
      kind: "publication-opened",
      subject: `PR ready: ${store.externalIdFor(publication.taskRef) ?? publication.head}`,
      body: url,
    },
    clock(),
  );
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}


// ---- the merge sweep (v21; four review rounds are the spec) ---------------

const MERGE_LEASE_MS = 5 * 60_000;
// F1: a firing row is STALE only when this deadline passes - one sweep
// interval plus grace, stamped at the CAS, never a guess.
const FIRING_GRACE_MS = 10 * 60_000;
const MERGE_MAX_ATTEMPTS = 3;

/** The exact terms a merge intent binds - drift supersedes, never surprises. */
export function mergeTermsHash(grant: PublicationGrant): string {
  return createHash("sha256")
    .update(
      "merge-terms/v1 " + grant.githubRepo + " " + grant.base + " " + grant.headPrefix + " " + (grant.mergeMethod ?? "") + " " + (grant.mergeDeleteBranch === true ? 1 : 0),
    )
    .digest("hex");
}

export type MergeReport = { merged: number; refused: number; skipped: number; problems: string[] };

/** One fresh, WINNING observation - the only tuple that may authorize. */
async function observeOne(
  store: Store,
  exec: PublishExec,
  clock: () => Date,
  githubRepo: string,
  prNumber: number,
  protection?: { base: string; checks: string[] },
): Promise<{ ok: true; state: string; headSha: string } | { ok: false; why: string; intentSettled?: boolean }> {
  const generation = store.reserveObservation(githubRepo, prNumber);
  const viewed = await exec(
    "gh",
    ["pr", "view", String(prNumber), "--repo", "github.com/" + githubRepo, "--json", "statusCheckRollup,headRefOid,state,isDraft,baseRefName,number,url,mergeStateStatus"],
    { timeoutMs: EXEC_TIMEOUT_MS },
  );
  if (viewed.code !== 0) return { ok: false, why: firstLine(viewed.stderr) || ("exit " + viewed.code) };
  let payload: { statusCheckRollup?: unknown; headRefOid?: unknown; state?: unknown; isDraft?: unknown; mergeStateStatus?: unknown; baseRefName?: unknown; number?: unknown; url?: unknown };
  try {
    payload = JSON.parse(viewed.stdout) as typeof payload;
  } catch {
    return { ok: false, why: "gh said something that is not JSON" };
  }
  const headSha = typeof payload.headRefOid === "string" ? payload.headRefOid : null;
  if (headSha === null) return { ok: false, why: "no head OID in the answer" };
  if (payload.isDraft === true) return { ok: false, why: "draft" };
  if (String(payload.state ?? "").toUpperCase() === "MERGED") {
    const publication = store.handle.prepare("SELECT id FROM publication WHERE github_repo=? AND pr_number=? ORDER BY id DESC LIMIT 1").get(githubRepo, prNumber);
    if (publication === undefined) return { ok: false, why: "unbound-observation" };
    const observed = settleObservedMergeIntent(store, Number(publication["id"]), { githubRepo, prNumber, generation, head: headSha, base: typeof payload.baseRefName === "string" ? payload.baseRefName : "", url: typeof payload.url === "string" ? payload.url : "", number: typeof payload.number === "number" ? payload.number : 0, state: "MERGED" }, clock(), payload.statusCheckRollup);
    return observed.won ? { ok: false, why: "pr-merged", intentSettled: observed.settled } : { ok: false, why: "stale-observation" };
  }
  if (String(payload.state ?? "").toUpperCase() !== "OPEN") return { ok: false, why: "pr-" + String(payload.state ?? "gone").toLowerCase() };
  if (protection !== undefined && (payload.baseRefName !== protection.base || payload.number !== prNumber
      || payload.url !== `https://github.com/${githubRepo}/pull/${prNumber}` || payload.isDraft !== false)) {
    return { ok: false, why: "pr-identity-changed" };
  }
  const summary = summarizeChecks(payload.statusCheckRollup);
  const state = protection && summary === "passing" && !completeRequiredChecks(payload.statusCheckRollup, protection.checks)
    ? "none" : summary;
  const settled = settleWithChecks(store, { githubRepo, prNumber, headSha, state, generation }, payload.statusCheckRollup, clock());
  // A losing settle is NO observation (round-4 finding 24).
  if (!settled.won) return { ok: false, why: "stale-observation" };
  if (protection && payload.mergeStateStatus !== "CLEAN") return { ok: false, why: "GitHub has not confirmed this pull request is ready to merge" };
  return { ok: true, state, headSha };
}

// GitHub accepts explicitly skipped conditional jobs (including the nightly
// Node 22 joins on a PR). Missing jobs and an entirely skipped set provide
// no evidence. CLEAN independently checks GitHub's branch and app bindings.
function completeRequiredChecks(rollup: unknown, required: string[]): boolean {
  if (!Array.isArray(rollup)) return false;
  const seen = new Set<string>();
  let passed = false;
  for (const entry of rollup) {
    if (!entry || typeof entry !== "object") return false;
    const check = entry as Record<string, unknown>;
    const run = check["__typename"] === "CheckRun";
    const name = run ? check["name"] : check["context"];
    if (typeof name !== "string" || !name || (run ? check["status"] !== "COMPLETED" : check["__typename"] !== "StatusContext")) return false;
    const result = run ? check["conclusion"] : check["state"];
    if (result !== "SUCCESS" && !(run && result === "SKIPPED")) return false;
    if (required.includes(name)) {
      if (seen.has(name)) return false;
      seen.add(name);
      if (result === "SUCCESS") passed = true;
    }
  }
  return passed && seen.size === required.length;
}

// Classic REST protection alone does not say whether a queue governs this
// branch. Only admit a protected personal repository when GitHub also proves
// the exact branch has strict, admin-enforced checks and explicitly no queue.
const PROTECTED_BRANCH = `query($owner:String!,$name:String!,$branch:String!,$ref:String!){
  repository(owner:$owner,name:$name){
    nameWithOwner owner{__typename} mergeQueue(branch:$branch){id}
    ref(qualifiedName:$ref){name prefix branchProtectionRule{
      requiresStatusChecks requiresStrictStatusChecks isAdminEnforced requiredStatusCheckContexts
    }}
  }
}`;

async function strictPersonalBranch(exec: PublishExec, githubRepo: string, base: string): Promise<string[] | null> {
  const [owner, name] = githubRepo.split("/");
  if (!owner || !name || githubRepo !== owner + "/" + name) return null;
  const result = await exec("gh", ["api", "graphql", "--hostname", "github.com", "-f", "query=" + PROTECTED_BRANCH,
    "-f", "owner=" + owner, "-f", "name=" + name, "-f", "branch=" + base, "-f", "ref=refs/heads/" + base], { timeoutMs: EXEC_TIMEOUT_MS });
  if (result.code !== 0 || result.timedOut || result.notFound) return null;
  try {
    const answer = JSON.parse(result.stdout) as { errors?: unknown; data?: { repository?: {
      nameWithOwner?: unknown; owner?: { __typename?: unknown }; mergeQueue?: unknown;
      ref?: { name?: unknown; prefix?: unknown; branchProtectionRule?: {
        requiresStatusChecks?: unknown; requiresStrictStatusChecks?: unknown; isAdminEnforced?: unknown; requiredStatusCheckContexts?: unknown;
      } };
    } } };
    const repo = answer.data?.repository, ref = repo?.ref, rule = ref?.branchProtectionRule;
    const checks = rule?.requiredStatusCheckContexts;
    return answer.errors === undefined && repo?.nameWithOwner === githubRepo && repo.owner?.__typename === "User"
      && repo.mergeQueue === null && ref?.name === base && ref.prefix === "refs/heads/"
      && rule?.requiresStatusChecks === true && rule.requiresStrictStatusChecks === true && rule.isAdminEnforced === true
      && Array.isArray(checks) && checks.length > 0 && checks.every(check => typeof check === "string" && check.trim() !== "") ? checks : null;
  } catch { return null; }
}

async function proveNoMergeQueue(
  exec: PublishExec,
  githubRepo: string,
  base: string,
): Promise<{ ok: true; protection?: { base: string; checks: string[] } } | { ok: false; why: "merge-queue" | "merge-queue-unknown" }> {
  const rules = await exec(
    "gh",
    ["api", "--paginate", "--slurp", "--hostname", "github.com", "repos/" + githubRepo + "/rules/branches/" + encodeURIComponent(base)],
    { timeoutMs: EXEC_TIMEOUT_MS },
  );
  if (rules.code !== 0 || rules.timedOut || rules.notFound) return { ok: false, why: "merge-queue-unknown" };
  try {
    const pages = JSON.parse(rules.stdout) as unknown;
    if (!Array.isArray(pages) || pages.length === 0 || !pages.every(Array.isArray)) return { ok: false, why: "merge-queue-unknown" };
    const flat = (pages as unknown[]).flat();
    for (const rule of flat) {
      if (typeof rule !== "object" || rule === null || !("type" in rule) || typeof rule.type !== "string" || !rule.type) return { ok: false, why: "merge-queue-unknown" };
      if (rule.type === "merge_queue") {
        return { ok: false, why: "merge-queue" };
      }
    }
  } catch {
    return { ok: false, why: "merge-queue-unknown" };
  }
  // A protected branch needs an independent, positive proof.
  const classic = await exec(
    "gh",
    ["api", "--include", "--hostname", "github.com", "repos/" + githubRepo + "/branches/" + encodeURIComponent(base) + "/protection"],
    { timeoutMs: EXEC_TIMEOUT_MS },
  );
  if (classic.timedOut || classic.notFound) return { ok: false, why: "merge-queue-unknown" };
  const statusLine = classic.stdout.split("\n")[0] ?? "";
  if (classic.code === 0 && /^HTTP\/[\d.]+ 200(?:\s|$)/.test(statusLine)) {
    const checks = await strictPersonalBranch(exec, githubRepo, base);
    return checks ? { ok: true, protection: { base, checks } } : { ok: false, why: "merge-queue-unknown" };
  }
  if (classic.code !== 0 && /^HTTP\/[\d.]+ 404(?:\s|$)/.test(statusLine)) return { ok: true };
  return { ok: false, why: "merge-queue-unknown" };
}

/**
 * Merge what the grant allows and the evidence proves: this plane's own
 * publications, on this repo, whose PR was OBSERVED green on the exact
 * head - through a claim lease, a live-grant re-read, the queue proof,
 * and GitHub's own head CAS. Every refusal is typed and durable.
 */
export async function sweepMerges(
  store: Store,
  options: { repo: string; runner?: string; clock?: () => Date; exec?: PublishExec },
): Promise<MergeReport> {
  const clock = options.clock ?? (() => new Date());
  const exec = options.exec ?? execRun;
  const who = options.runner ?? "publish";
  const report: MergeReport = { merged: 0, refused: 0, skipped: 0, problems: [] };
  // Person-needed merge episodes are STAMPED and episodic (arc 3 findings
  // 14/22/23): one open episode per publication nags, resolution closes it,
  // and a recurrence after repair pages again. Success and plain status
  // pages stay classless — a merged PR needs nobody.
  const page = (publication: Publication, key: string, subject: string, body: string): void => {
    store.enqueueNotification({ source: { run: publication.run }, dedupeKey: key, kind: "merge", subject, body }, clock());
  };
  const pagePerson = (publication: Publication, suffix: string, subject: string, body: string): void => {
    store.enqueueEpisode(
      `merge-attn:${publication.id}`,
      { source: { run: publication.run }, kind: "merge", subject, body, pushClass: "merge", link: "/tasks?view=ready" },
      suffix,
      clock(),
    );
  };

  const grant = store.publicationGrantFor(options.repo);

  const publications = new Map(store.openedPublications().map(p => [p.id, p]));
  for (const row of store.handle.prepare("SELECT p.run FROM publication p JOIN merge_intent i ON i.publication=p.id WHERE i.state='firing'").all()) {
    const publication = store.publicationForRun(Number(row["run"]));
    if (publication !== null) publications.set(publication.id, publication);
  }
  for (const publication of publications.values()) {
    // A release's result merges only through `toolroll release` (release-once.md): the sweep never takes it up.
    if (releasePublication(store, publication.id)) { report.skipped++; continue; }
    // One bad row never stops the rest of the sweep: every other publication, in every project, still merges.
    try {
      if (publication.prNumber === null || publication.headSha === null) continue;
      const prNumber = publication.prNumber;
      const headSha = publication.headSha;
      // The local-repo fence (finding 6): repo B's publication never rides
      // repo A's sweep, whatever the remote terms coincide on.
      const ref = store.refForId(publication.taskRef);
      if (ref === null || ref.repo !== options.repo) continue;
      // A Flexible result merges only through its armed Ship (flexible-merge-guard.ts): never this sweep.
      if (flexibleMergeRefusal(store, ref.externalId, "publish-sweep") !== null) { report.skipped++; continue; }

      const prospectiveExec: PublishExec = (file, args, options) => { if (mergeIntentRecoveryHeld(store, publication.id)) throw new MergeRecoveryStop(); return exec(file, args, options); };
      const previous = store.mergeIntentFor(publication.id);
      if (previous?.state === "firing") {
        const intent = previous;
        if (intent.firingDeadline !== null && intent.firingDeadline <= clock().toISOString()) {
          const reread = await observeOne(store, exec, clock, publication.githubRepo, prNumber);
          if (!reread.ok && reread.why === "pr-merged") {
            if (reread.intentSettled === true) report.merged++;
          } else if (mergeIntentRecoveryHeld(store, publication.id)) { report.skipped++;
          } else if (!reread.ok && reread.why.startsWith("pr-")) {
            store.settleMergeIntent(intent.id, intent.generation, "superseded", clock(), {
              error: reread.why, from: "firing", bumpGeneration: true,
            });
          } else if (reread.ok && reread.headSha !== intent.headSha) {
            store.settleMergeIntent(intent.id, intent.generation, "superseded", clock(), {
              error: "the head moved while the firing claim was stale", from: "firing", bumpGeneration: true,
            });
          } else {
            report.skipped++;
            pagePerson(
              publication, "half-fired",
              "PR #" + prNumber + " may have half-merged",
              "A merge was issued and its owner went silent; the PR is still open on the same commit. Nothing retries by itself. If you want it fired again: toolroll publish refire " + prNumber + " --as <you> --token <t>.",
            );
          }
        } else {
          report.skipped++;
        }
        continue;
      }

      if (grant === null || grant.merge !== true || grant.mergeMethod == null || publication.githubRepo !== grant.githubRepo) { report.skipped++; continue; }
      const method = grant.mergeMethod;
      const termsHash = mergeTermsHash(grant);
      if (mergeIntentRecoveryHeld(store, publication.id) && previous?.state !== "firing") { report.skipped++; continue; }
      const blocker = store.mergeBlockerFor(publication.id);
      if (blocker !== null) {
        report.skipped++;
        pagePerson(
          publication, "blocked",
          "PR #" + prNumber + " holds for a repair",
          "A CI repair (" + (blocker.taskId ?? "?") + ") is in flight. It merges nothing until you lift it: toolroll publish unblock " + prNumber + ".",
        );
        continue;
      }

      const created = store.createMergeIntent(
        { publication: publication.id, repo: options.repo, grantTermsHash: termsHash, headSha, method, deleteBranch: grant.mergeDeleteBranch === true },
        clock(),
      );
      if (created === "recovery-held") { report.skipped++; continue; }
      const intent = store.mergeIntentFor(publication.id);
      if (intent === null || intent.state === "merged" || intent.state === "refused" || intent.state === "superseded") continue;

      // WAITING-HUMAN never fires itself (E1): the person is paged once,
      // episodically, with the exact ceremony that releases it.
      if (intent.state === "waiting-human") {
        report.skipped++;
        pagePerson(
          publication, "waiting-human",
          "PR #" + prNumber + " waits for your go-ahead",
          "Merges wait for you while this posture holds. When you want it merged: toolroll publish merge " + prNumber + " --as <you> --token <t>. It still merges only when CI is seen green on the exact head.",
        );
        continue;
      }

      // FIRING is one-shot (E1): a live firing row belongs to its owner.
      // A STALE one (deadline passed) recovers by STRUCTURED REMOTE REREAD
      // (F1): an observed terminal settles it; an OPEN same-head PR is
      // NEVER auto-retried - the person gets the recovery ceremony.

      const claim = store.claimMergeIntent(intent.id, who, MERGE_LEASE_MS, clock());
      if (claim === null) continue; // someone else's live claim
      const settle = (state: "merged" | "refused" | "superseded" | "pending", detail: { error?: string | null; receipt?: string | null; countAttempt?: boolean; from?: "claimed" | "firing"; intentSettled?: boolean } = {}) =>
        store.settleMergeIntent(intent.id, claim.generation, state, clock(), { from: "claimed", ...detail });

      // The live grant, re-read AFTER the claim (finding 7): revocation,
      // narrowing, or any term drift supersedes rather than merges.
      const live = store.publicationGrantFor(options.repo);
      if (live === null || live.merge !== true || mergeTermsHash(live) !== termsHash || intent.headSha !== headSha) {
        settle("superseded", { error: "the grant or the head moved since this intent was written" });
        continue;
      }

      const queue = await proveNoMergeQueue(prospectiveExec, grant.githubRepo, grant.base);
      if (mergeIntentRecoveryHeld(store, publication.id)) { report.skipped++; continue; }
      if (!queue.ok) {
        if (!settle("refused", { error: queue.why })) { report.skipped++; continue; }
        report.refused++;
        pagePerson(
          publication, queue.why,
          "PR #" + prNumber + " will not auto-merge",
          queue.why === "merge-queue"
            ? "This branch requires a merge queue. Add PR #" + prNumber + " to the queue on GitHub."
            : "Toolroll could not verify the branch protection and queue settings. Review them on GitHub, then run toolroll publish rearm " + prNumber + ".",
        );
        continue;
      }

      // One fresh, winning observation - green on the EXACT publication head.
      const seen = await observeOne(store, prospectiveExec, clock, grant.githubRepo, prNumber, queue.protection);
      if (mergeIntentRecoveryHeld(store, publication.id)) { report.skipped++; continue; }
      if (!seen.ok) {
        if (seen.why === "pr-merged" && seen.intentSettled === true) { report.merged++; continue; }
        if (seen.why === "draft") {
          if (!settle("refused", { error: "draft" })) { report.skipped++; continue; }
          report.refused++;
          pagePerson(
            publication, "draft",
            "PR #" + prNumber + " is a draft",
            "Drafts never merge themselves. Mark it ready on GitHub, then run: toolroll publish rearm " + prNumber + ".",
          );
        } else if (seen.why.startsWith("pr-")) {
          settle("superseded", { error: seen.why });
        } else {
          settle("pending");
          report.problems.push("PR #" + prNumber + ": " + seen.why);
        }
        continue;
      }
      if (seen.headSha !== headSha || seen.state !== "passing") {
        settle(seen.headSha !== headSha ? "superseded" : "pending", {
          error: seen.headSha !== headSha ? "the head moved" : "CI is " + seen.state + ", not green",
        });
        continue;
      }

      // The linearization point (E1): claimed -> firing as a DURABLE CAS
      // re-proving grant terms, head, and basis-specific authority in one
      // transaction. Before it commits, a revocation wins; after, the
      // issued call is one-shot and no revocation demotes it.
      const fired = store.fireMergeIntent(
        intent.id, claim.generation,
        { repo: options.repo, headSha, liveGrantTermsHash: mergeTermsHash(live), graceMs: FIRING_GRACE_MS },
        clock(),
      );
      if (!fired.ok) {
        if (fired.outcome === "waiting-human") {
          report.skipped++;
          pagePerson(
            publication, "waiting-human",
            "PR #" + prNumber + " waits for your go-ahead",
            fired.why + " - when you want it merged: toolroll publish merge " + prNumber + " --as <you> --token <t>.",
          );
        }
        continue;
      }

      const merged = await prospectiveExec(
        "gh",
        [
          "pr", "merge", String(prNumber),
          "--repo", "github.com/" + grant.githubRepo,
          "--" + method,
          "--match-head-commit", headSha,
          ...(grant.mergeDeleteBranch === true ? ["--delete-branch"] : []),
        ],
        { timeoutMs: EXEC_TIMEOUT_MS },
      );

      if (mergeIntentRecoveryHeld(store, publication.id)) {
        const observed = await observeOne(store, exec, clock, publication.githubRepo, prNumber);
        if (!observed.ok && observed.why === "pr-merged" && observed.intentSettled === true) report.merged++;
        else report.skipped++;
        continue;
      }
      if (merged.code === 0) {
        let won = false;
        store.transact(() => {
          won = settle("merged", { receipt: "merged " + headSha.slice(0, 12) + " at " + clock().toISOString(), countAttempt: true, from: "firing" });
          if (!won) return;
          store.recordPublicationRemoteState(publication.id, "MERGED", clock());
          store.resolveCiEpisodes(grant.githubRepo, prNumber, null, clock());
        });
        if (!won) { report.skipped++; continue; }
        report.merged++;
        store.resolveEpisodes(`merge-attn:${publication.id}`, clock());
        page(
          publication,
          "merge:" + publication.id + ":merged",
          "merged: PR #" + prNumber,
          (publication.prUrl ?? grant.githubRepo) + " - " + method + " of " + headSha.slice(0, 12) + ", under the merge terms you approved.",
        );
        continue;
      }

      // NEVER classify from the exit code alone (only auth=4 is distinct):
      // re-read structured state and let the PR say what happened.
      if (merged.code === 4) {
        if (!settle("refused", { error: "credential", countAttempt: true, from: "firing" })) { report.skipped++; continue; }
        report.refused++;
        pagePerson(
          publication, "credential",
          "PR #" + prNumber + ": gh is not signed in",
          "The merge acts as this machine's GitHub account, and it could not authenticate. Run gh auth login, then: toolroll publish rearm " + prNumber + ".",
        );
        continue;
      }
      const after = await observeOne(store, exec, clock, grant.githubRepo, prNumber);
      if (!after.ok && after.why === "pr-merged") {
        if (after.intentSettled === true) report.merged++;
      } else if (!after.ok && (after.why === "draft" || after.why.startsWith("pr-"))) {
        const won = settle(after.why === "draft" ? "refused" : "superseded", { error: after.why, countAttempt: true, from: "firing" });
        if (won && after.why === "draft") report.refused++;
      } else if (after.ok && after.headSha !== headSha) {
        settle("superseded", { error: "the head moved during the attempt", countAttempt: true, from: "firing" });
      } else if (intent.attempts + 1 >= MERGE_MAX_ATTEMPTS) {
        if (!settle("refused", { error: firstLine(merged.stderr) || "the merge was rejected", countAttempt: true, from: "firing" })) { report.skipped++; continue; }
        report.refused++;
        pagePerson(
          publication, "rejected",
          "PR #" + prNumber + " would not merge",
          (firstLine(merged.stderr) || "GitHub rejected the merge") + " - likely branch protection, required reviews, or a conflict. Fix the cause, then run: toolroll publish rearm " + prNumber + ".",
        );
      } else {
        settle("pending", { error: firstLine(merged.stderr) || "transport", countAttempt: true, from: "firing" });
      }
    } catch (error) {
      if (error instanceof MergeRecoveryStop) { report.skipped++; continue; }
      report.problems.push("publication " + publication.id + ": " + (error instanceof Error ? error.message : String(error)));
    }
  }
  return report;
}

/** A conditional settle (store.settleObservation) and, only when it won, that head's checks' own timing (v146 ci_check),
 * in one transaction: a stale, losing answer neither settles nor records a check. */
function settleWithChecks(
  store: Store,
  observation: { githubRepo: string; prNumber: number; headSha: string; state: "passing" | "failing" | "running" | "none"; generation: number },
  rollup: unknown,
  now: Date,
): { won: boolean } {
  return store.transact(() => {
    const settled = store.settleObservation(observation, now);
    if (settled.won) recordCiChecks(store, observation.githubRepo, observation.prNumber, observation.headSha, parseCiRollup(rollup), now);
    return settled;
  });
}

/** A prospective command was refused; prior issued custody remains untouched. */
class MergeRecoveryStop extends Error {}
