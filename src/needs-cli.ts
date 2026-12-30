/**
 * `toolroll needs [--repo <path>] [--limit <n>] [--json]` and shared `collectNeeds()` helper
 * (also consumed by `toolroll brief --since <time> --json`).
 *
 * Returns every item currently waiting on a person — tasks needing approval, review, answers,
 * or unblocking; held releases; waiting flow cards; and provider sign-in pauses — with one
 * stable single-line summary per item and a deep console URL the person can open to act.
 * Read-only: never mutates state, approves anything, or calls a model.
 */
import { dirname, resolve } from "node:path";
import { canonicalProject, projectName } from "./project.js";
import { openAuthPauses, providerName, signInReason } from "./provider-auth.js";
import { startBuilderHref } from "./needs-you.js";
import { flowAsks, releaseAsks, releaseSheetHref } from "./server/home-asks.js";
import type { Store } from "./store.js";
import { loadConsoleUrl, readUpConsoleUrl } from "./webhooks.js";
import { workIndexPage, type WorkAskGroup, type WorkIndexItem } from "./work-index.js";
import type { WorkSummaryAccess } from "./work-summary.js";

type NeedItemKind = "task" | "release" | "flow" | "sign-in";

type NeedItem = {
  id: string;
  kind: NeedItemKind;
  group: WorkAskGroup;
  title: string;
  project: string | null;
  repo: string | null;
  status: string;
  reason: string;
  action: string;
  href: string;
  url: string | null;
  waitingSince: string | null;
  line: string;
};

export type NeedsReport = {
  count: number;
  consoleUrl: string | null;
  totals: Record<WorkAskGroup, number>;
  items: NeedItem[];
  truncated: boolean;
};

export type CollectNeedsOptions = {
  stateDir: string;
  evidenceRoot: string;
  access: WorkSummaryAccess;
  viewer: { name: string; approver: boolean } | null;
  /** Whose drafted workflows may be named: `viewer` when left out. */
  draftsOf?: string | null;
  project?: string | null;
  limit?: number;
  env?: Record<string, string | undefined>;
};

const ONE_LINE = (value: string): string => value.replace(/\s+/g, " ").trim();

export function resolveConsoleBaseUrl(stateDir: string, env: Record<string, string | undefined> = process.env): string | null {
  return loadConsoleUrl(env, stateDir) ?? readUpConsoleUrl(stateDir);
}

export function consoleDeepLink(base: string | null, href: string): string | null {
  return base === null ? null : `${base}${href}`;
}

function taskNeedHref(item: WorkIndexItem): string {
  if (item.askGroup === "release") return releaseSheetHref(item.activeTaskId);
  const code = item.primaryAction?.code ?? null;
  if (code === "answer-decision" && item.primaryAction?.target.decisionId != null) {
    return `/d/${item.primaryAction.target.decisionId}`;
  }
  if ((code === "open-result" || code === "inspect-run") && item.resultRunId !== null) {
    return `/r/${item.resultRunId}`;
  }
  if (code === "start-worker") return startBuilderHref(item.activeTaskId);
  if (code === "sign-in") return "/settings/agents";
  return `/t/${encodeURIComponent(item.activeTaskId)}`;
}

function formatNeedLine(item: Omit<NeedItem, "line">): string {
  const tag = `[${item.group}]`;
  const where = item.project === null ? "" : ` (${item.project})`;
  const target = item.url ?? item.href;
  const reason = ONE_LINE(item.reason);
  const title = ONE_LINE(item.title);
  return `${tag} ${item.id}${where}: ${title} — ${reason} — ${target}`;
}

function makeItem(fields: Omit<NeedItem, "line">): NeedItem {
  return { ...fields, line: formatNeedLine(fields) };
}

/** Collect every item currently waiting on a person within `opts.access`, with deep console links. */
export function collectNeeds(store: Store, now: Date, opts: CollectNeedsOptions): NeedsReport {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 50));
  const project = opts.project ?? null;
  const consoleUrl = resolveConsoleBaseUrl(opts.stateDir, opts.env);
  const page = workIndexPage(store, now, opts.access, {
    view: "needs-you",
    limit,
    ...(project === null ? {} : { project }),
    root: opts.evidenceRoot,
  });

  const all: NeedItem[] = [];
  for (const item of page.items) {
    const group: WorkAskGroup = item.askGroup ?? "other";
    const kind: NeedItemKind = group === "release" ? "release" : "task";
    const href = taskNeedHref(item);
    const repo = item.blocker && item.signInProvider ? null : item.repo;
    all.push(makeItem({
      id: item.rootId,
      kind,
      group,
      title: item.title,
      project: repo === null ? null : projectName(repo),
      repo,
      status: item.status.label,
      reason: item.status.detail || item.status.label,
      action: item.primaryAction?.label ?? item.status.label,
      href,
      url: consoleDeepLink(consoleUrl, href),
      waitingSince: item.listedAt ?? item.updatedAt,
    }));
  }

  const fallbackApprover = opts.viewer ?? (() => {
    const approvers = store.listApprovers();
    return approvers.length > 0 ? { name: approvers[0]!.name, approver: true } : null;
  })();

  if (fallbackApprover !== null && fallbackApprover.approver) {
    const rel = releaseAsks(store, now, opts.access, project, true);
    for (const row of rel.held) {
      all.push(makeItem({
        id: row.id,
        kind: "release",
        group: "release",
        title: row.title,
        project: row.repo === null ? null : projectName(row.repo),
        repo: row.repo,
        status: "Release held",
        reason: row.line ?? "Waiting for release approval.",
        action: row.action.label,
        href: row.href,
        url: consoleDeepLink(consoleUrl, row.href),
        waitingSince: row.at,
      }));
    }
    const visibleRepos = opts.access.repos === null
      ? [...new Set([...store.knownRepos(), ...store.listProjects().map(one => one.path)])]
      : [...opts.access.repos];
    const flows = flowAsks(store, visibleRepos, fallbackApprover, project, opts.draftsOf ?? opts.viewer?.name ?? null);
    for (const row of flows) {
      all.push(makeItem({
        id: row.id,
        kind: "flow",
        group: "approve",
        title: row.title,
        project: row.repo === null ? null : projectName(row.repo),
        repo: row.repo,
        status: "Flow card waiting",
        reason: row.line ?? "Waiting for your decision.",
        action: row.action.label,
        href: row.href,
        url: consoleDeepLink(consoleUrl, row.href),
        waitingSince: row.at,
      }));
    }
  }

  if (opts.access.repos === null && project === null) {
    for (const pause of openAuthPauses(store)) {
      if (page.items.some(item => item.signInProvider === pause.provider)) continue;
      const href = "/settings/agents";
      all.push(makeItem({
        id: `sign-in:${pause.provider}`,
        kind: "sign-in",
        group: "other",
        title: `Sign in to ${providerName(pause.provider)}`,
        project: null,
        repo: null,
        status: "Sign in needed",
        reason: signInReason(pause),
        action: "Sign in",
        href,
        url: consoleDeepLink(consoleUrl, href),
        waitingSince: pause.openedAt,
      }));
    }
  }

  const totals: Record<WorkAskGroup, number> = { release: 0, approve: 0, answer: 0, wrong: 0, review: 0, other: 0 };
  for (const one of all) totals[one.group] += 1;
  const truncated = all.length > limit || page.nextCursor !== null;
  const items = all.slice(0, limit);
  return { count: all.length, consoleUrl, totals, items, truncated };
}

/**
 * Parse a `--since <time>` argument for `toolroll brief`:
 * accepts relative durations (`30m`, `12h`, `24h`, `7d`, `2w`) or ISO-8601 dates/timestamps.
 * Returns canonical ISO timestamp string, or null when invalid.
 */
export function parseSinceTime(raw: string, now: Date): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const rel = /^(\d{1,5})([mhdw])$/i.exec(trimmed);
  if (rel !== null) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    if (!Number.isSafeInteger(amount) || amount < 1) return null;
    const mult = unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : 7 * 86_400_000;
    const ms = amount * mult;
    if (ms > 10 * 365 * 86_400_000) return null;
    return new Date(now.getTime() - ms).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }
  return null;
}

/** Resolve an optional `--repo` filter into its canonical project path (matching known repos when present). */
export function resolveNeedsProject(given: string | undefined): string | null {
  if (given === undefined || given.trim() === "") return null;
  return canonicalProject(given) ?? resolve(given);
}

/** Compute the state directory beside the database file for console-URL lookup. */
export function stateDirOfDatabase(databaseFile: string): string {
  return databaseFile === ":memory:" ? "" : dirname(databaseFile);
}
