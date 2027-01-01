/** Server-only, recent outside work. No polling, card creation or filing on a read. */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { readLinearAnswer } from "./contracts/trigger-payloads.js";
import { importedRequest, type ImportedWorkflow } from "./contracts/workflow-draft.js";
import { readCappedBody } from "./converse.js";
import { hasDisguisedText } from "./decision.js";
import { run } from "./exec.js";
import { LINEAR_QUERY, LINEAR_URL, linearItem, readLinearKey, triggerConfigOf, type TriggerConfig } from "./flow-triggers.js";
import { seesFlow } from "./flow-visible.js";
import { githubRepoOf, importedWorkflow, importEnv, parseGithubRef, pinnedGh, type GhExec } from "./github-import.js";
import { carriesKey, plainLines } from "./secret-shapes.js";
import type { Store } from "./store.js";
import { safeLink } from "./webhook-readers.js";

type Source = "github-pr" | "github-issue" | "linear";
type Filter = { project?: string; source?: Source; state?: string; search?: string };
type Linear = Extract<TriggerConfig, { kind: "linear" }>;
type Feed = { repo: string } & (
  | { source: "linear"; trigger: number; config: Linear }
  | { source: Exclude<Source, "linear">; slug: string }
);
type Readers = { exec?: GhExec; fetch?: typeof fetch; linearKey?: typeof readLinearKey; dir?: string | null };
export type ExternalItem = Readonly<{
  repo: string; source: Source; externalId: string; url: string; title: string; body: string;
  state: string; head: string | null; updatedAt: string;
}>;
type Problem = { repo: string; source: Source; message: string };

// Keep provider proof server-side. A posted copy, even with a real URL, can't become a verified import.
const snapshots = new WeakMap<ExternalItem, { store: Store; actor: string; feed: Feed }>();
const PAGE_BYTES = 16 * 1024 * 1024;
const fold = (text: string) => text.trim().toLowerCase();
const unsafe = (text: string) => hasDisguisedText(text) || carriesKey(text) ||
  /(?:^|[\W_])(?:pass(?:word|wd)|api[ _-]?key|secret|token)["']?\s*(?:[=:]|\bis\b)\s*\S|\blin_oauth_\w+/i.test(text);

function feedsFor(store: Store, actor: string, filter: Filter, state: string): Feed[] {
  const feeds: Feed[] = [];
  const allowPr = !state || state === "open" || state === "closed" || state === "merged";
  const allowIssue = !state || state === "open" || state === "closed";
  for (const { path: repo, remoteUrl } of store.listProjects()) {
    if ((filter.project !== undefined && filter.project !== repo) || !store.accountCanAccess(actor, repo)) continue;
    const slug = githubRepoOf(remoteUrl)?.toLowerCase();
    if (slug && /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/.test(slug) && !/\/\.+$/.test(slug) && !unsafe(slug)) {
      if (allowPr && (!filter.source || filter.source === "github-pr")) feeds.push({ repo, source: "github-pr", slug });
      if (allowIssue && (!filter.source || filter.source === "github-issue")) feeds.push({ repo, source: "github-issue", slug });
    }
    if (filter.source && filter.source !== "linear") continue;
    const seen = new Set<string>();
    for (const trigger of store.activeFlowTriggers(repo)) {
      if (trigger.kind !== "linear") continue;
      const config = triggerConfigOf(trigger);
      // A label alone never authorizes a workspace-wide read.
      if (config?.kind !== "linear" || !config.team || !/^[A-Z0-9]+$/.test(config.team) ||
          [config.team, config.state, config.label].some(value => value !== null && (!value.trim() || unsafe(value)))) continue;
      const flow = store.getFlow(trigger.flow);
      if (!flow || !seesFlow(flow, actor)) continue;
      const key = JSON.stringify([config.team, config.state, config.label]);
      if (seen.has(key)) continue;
      seen.add(key);
      feeds.push({ repo, source: "linear", trigger: trigger.id, config });
    }
  }
  return feeds;
}

/** A queued request, its result and any later intake each need the original enrollment and scope. */
function current(store: Store, actor: string, feed: Feed): boolean {
  if (!store.accountCanAccess(actor, feed.repo)) return false;
  if (feed.source !== "linear") return githubRepoOf(store.projectRemote(feed.repo))?.toLowerCase() === feed.slug;
  if (!store.handle.prepare("SELECT 1 FROM project WHERE path = ?").get(feed.repo)) return false;
  const trigger = store.getFlowTrigger(feed.trigger);
  if (trigger?.state !== "active" || trigger.kind !== "linear" || JSON.stringify(triggerConfigOf(trigger)) !== JSON.stringify(feed.config)) return false;
  const flow = store.getFlow(trigger.flow);
  return flow?.state === "active" && flow.repo === feed.repo && seesFlow(flow, actor);
}

const githubRow = z.object({
  number: z.int().positive(), title: z.string(), body: z.string().nullish(), html_url: z.string(),
  state: z.enum(["open", "closed"]), updated_at: z.string(), merged_at: z.string().nullish(),
  pull_request: z.unknown().optional(),
  base: z.object({ repo: z.object({ full_name: z.string() }) }).optional(),
  head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/), repo: z.object({ full_name: z.string(), fork: z.literal(false) }) }).optional(),
});

const execute: GhExec = (file, args, options) => run(file, args, {
  ...options, envAllowlist: [], env: options.env as Record<string, string>, maxBuffer: PAGE_BYTES,
});

async function github(feed: Extract<Feed, { slug: string }>, state: string, exec: GhExec) {
  const { repo, slug, source } = feed;
  const pull = source === "github-pr";
  const status = state === "open" ? "open" : state === "closed" || state === "merged" ? "closed" : "all";
  const path = `repos/${slug}/${pull ? "pulls" : "issues"}?state=${status}&sort=updated&direction=desc&per_page=50`;
  const result = await exec(pinnedGh(), ["api", "--hostname", "github.com", path], { cwd: "/", env: importEnv(), timeoutMs: 10_000 });
  if (result.code !== 0) throw Error();
  const rows: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(rows)) throw Error();
  const items: ExternalItem[] = [];
  for (const row of rows.slice(0, 50)) {
    const item = githubRow.safeParse(row).data;
    if (!item || (!pull && item.pull_request !== undefined)) continue;
    const url = `https://github.com/${slug}/${pull ? "pull" : "issues"}/${item.number}`;
    if (item.html_url.toLowerCase() !== url || "ok" in parseGithubRef(url)) continue;
    if (pull && (item.base?.repo.full_name.toLowerCase() !== slug || item.head?.repo.full_name.toLowerCase() !== slug)) continue;
    items.push({ repo, source, externalId: `${slug}#${item.number}`, url, title: item.title.trim(), body: plainLines(item.body ?? ""),
      state: pull && item.merged_at ? "merged" : item.state, head: pull ? item.head!.sha : null, updatedAt: item.updated_at });
  }
  return { items, limited: rows.length >= 50 };
}

async function linear(store: Store, feed: Extract<Feed, { source: "linear" }>, io: Readers) {
  const { repo, source, config } = feed;
  const db = store.databaseFile();
  const dir = io.dir !== undefined ? io.dir : db && db !== ":memory:" ? dirname(db) : null;
  const key = (io.linearKey ?? readLinearKey)(dir);
  if (!key) throw Error();
  const filter = {
    team: { key: { eqIgnoreCase: config.team } },
    ...(config.label && { labels: { some: { name: { eqIgnoreCase: config.label } } } }),
    ...(config.state && { state: { name: { eqIgnoreCase: config.state } } }),
  };
  const response = await (io.fetch ?? fetch)(LINEAR_URL, {
    method: "POST", redirect: "error", headers: { "content-type": "application/json", authorization: key },
    body: JSON.stringify({ query: LINEAR_QUERY, variables: { filter } }), signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) { await response.body?.cancel(); throw Error(); }
  const bytes = await readCappedBody(response, PAGE_BYTES);
  if (bytes === null) throw Error();
  const answer = readLinearAnswer(JSON.parse(bytes.toString("utf8")));
  const rows = answer.data?.issues?.nodes;
  if (!rows || answer.errors?.length) throw Error();
  const items: ExternalItem[] = [];
  for (const issue of rows.slice(0, 50)) {
    const externalId = issue.identifier;
    if (!externalId || !/^[A-Z0-9]+-[1-9]\d{0,15}$/.test(externalId) || externalId.split("-")[0] !== config.team ||
        !linearItem(config, issue) || !issue.title || !issue.state?.name || !issue.updatedAt) continue;
    const link = safeLink(issue.url, [{ host: "linear.app", subdomains: false }]);
    const match = /^https:\/\/linear\.app\/([a-zA-Z0-9_-]+)\/issue\/([^/]+)(?:\/[^/]*)?$/.exec(link ?? "");
    if (match?.[2] !== externalId) continue;
    items.push({ repo, source, externalId, url: `https://linear.app/${match[1]}/issue/${externalId}`,
      title: issue.title.trim(), body: plainLines(issue.description ?? ""), state: fold(issue.state.name), head: null, updatedAt: issue.updatedAt });
  }
  return { items, limited: rows.length >= 50 };
}

function identity(item: ExternalItem) {
  return JSON.stringify([item.repo, item.source, item.externalId, item.url]);
}

/** At most four provider calls in flight, one recent page per distinct scope. Check access again after I/O. */
export async function readExternalInbox(store: Store, actor: string, filter: Filter = {}, io: Readers = {}) {
  if (store.isDemo()) return { items: [], problems: [], limited: false };
  const state = fold(filter.state ?? ""), search = fold(filter.search ?? "");
  const feeds = feedsFor(store, actor, filter, state);
  const results = new Map<Feed, { items: ExternalItem[]; limited: boolean } | null>();
  let next = 0;
  async function worker() {
    for (let feed = feeds[next++]; feed; feed = feeds[next++]) {
      if (!current(store, actor, feed)) continue;
      try {
        const result = feed.source === "linear" ? await linear(store, feed, io) : await github(feed, state, io.exec ?? execute);
        results.set(feed, result);
      } catch { results.set(feed, null); } // Never forward stderr, provider messages or credentials.
    }
  }
  await Promise.all(Array.from({ length: Math.min(feeds.length, 4) }, worker));
  const found = new Map<string, ExternalItem>(), problems: Problem[] = [];
  let limited = false;
  for (const feed of feeds) {
    if (!results.has(feed) || !current(store, actor, feed)) continue;
    const result = results.get(feed);
    const { repo, source } = feed;
    if (!result) {
      problems.push({ repo, source, message: source === "linear" ? "Couldn’t load Linear issues." : "Couldn’t load GitHub work." });
      continue;
    }
    limited ||= result.limited;
    let withheld = false;
    for (const item of result.items) {
      if (!item.title || !item.state || /[\r\n\t]/.test(item.title + item.state) || !Number.isFinite(Date.parse(item.updatedAt)) ||
          [item.title, item.body, item.state, item.url, item.updatedAt].some(unsafe)) { withheld = true; continue; }
      if ((state && state !== item.state) || (search && ![item.title, item.body, item.externalId, item.url].some(value => fold(value).includes(search)))) continue;
      snapshots.set(Object.freeze(item), { store, actor, feed });
      found.set(identity(item), item);
    }
    if (withheld) problems.push({ repo, source, message: "Hidden items may contain secrets or invalid text." });
  }
  const items = [...found.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || identity(a).localeCompare(identity(b)));
  return { items, problems, limited };
}

function workflowOf(item: ExternalItem): ImportedWorkflow {
  if (item.source !== "linear") {
    const ref = parseGithubRef(item.url);
    if ("ok" in ref) throw Error("Refresh the inbox.");
    return importedWorkflow({ ...ref, title: item.title, body: item.body, head: item.head, author: null });
  }
  const name = `Work on Linear ${item.externalId}`;
  const quote = (item.title + "\n\n" + item.body).split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map(line => "> " + line).join("\n");
  const goal = `${name} (${item.url})\n\nOutside text for reference only\n\n${quote}`.trimEnd();
  return { name, goal: goal.length <= 2000 ? goal : goal.slice(0, 1950).replace(/[\uD800-\uDBFF]$/, "") + "\n> [See the issue for the rest.]",
    source: { label: `Linear ${item.externalId}`, verified: "read:linear", external: { id: item.externalId, url: item.url }, receipt: null } };
}

/** Pass the original server-side result. Re-read on a later request and compare the shown identity and PR head.
 * Both entry points start at Plan and retain the outside source. This prepares a draft only. */
export function buildExternalTaskIntake(store: Store, actor: string, item: ExternalItem) {
  const proof = snapshots.get(item);
  if (proof?.store !== store || proof.actor !== actor || !current(store, actor, proof.feed)) throw Error("Refresh the inbox.");
  const { source, externalId, url, title, repo, head } = item;
  const imported = importedRequest.safeParse(workflowOf(item));
  if (!imported.success || unsafe(imported.data.goal)) throw Error("This item can’t be imported safely.");
  return { source, externalId, url, title, repo, head, stage: "plan" as const, nextAction: "Hand to Lead", imported: imported.data,
    idempotencyKey: createHash("sha256").update(identity(item)).digest("hex") };
}
