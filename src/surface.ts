import { KNOWLEDGE_DESCRIPTORS } from "./knowledge-cli.js";
import { MEMORY_DESCRIPTORS } from "./memory-cli.js";
import { CARD_DESCRIPTOR } from "./card-cli.js";
import { FLAKY_DESCRIPTORS } from "./flaky-cli.js";
import { MODELS_DESCRIPTORS } from "./models-cli.js";
import { MAP_DESCRIPTORS } from "./code-map-cli.js";
import { FLOWS_DESCRIPTORS } from "./flows-cli.js";
import { ROADMAP_DESCRIPTORS } from "./roadmap-cli.js";
/**
 * The declared command guide (arc 5): the agent-facing surface as data,
 * dumped by `contract --commands`. This is DOCUMENTATION with a stable
 * shape, not authority — legacy verbs do not execute from it,
 * and the runtime envelope remains the truth. Its honest limits ride the
 * envelope itself as SURFACE_NOTES, because a source comment is invisible
 * to consumers (arc-5 review, finding 1).
 *
 * What the tests DO hold to the code: every root here is a routed verb
 * and every routed verb appears here; every declared flag lives in the
 * parser's global vocabulary with the declared arity; the subcommand
 * inventories for task/publish/config/approver match the
 * exported action lists their dispatchers consult; keyed mutations
 * declare --key; notableReasons come from DOCUMENTED_REASONS. What they
 * CANNOT prove — that a given flag is read by a given handler — is why
 * SURFACE_NOTES.flags says "intended".
 */

import { commandEntries, type CommandFlag, type CommandRow, type RemotePolicy } from './contracts/cli.js';
import type { LocalOwnerAct } from './local-owner.js';

/** A guide row and its flags are derived from their schemas in src/contracts/cli.ts. */
export type { CommandFlag, CommandRow, RemotePolicy };

/** A row as written below; its `remote` policy is stated once, in REMOTE_POLICY. */
type GuideRow = { readonly [K in keyof CommandRow as K extends "remote" ? never : K]: CommandRow[K] };

/** The guide's limits, stated machine-readably in every dump. */
export const SURFACE_NOTES = {
  authority: "documentation is not permission; legacy entries remain advisory",
  flags: "flags are intended per command and may use a global parser vocabulary",
  reasons: "curated, not exhaustive — the runtime `reason` field is the truth; ignore tokens you do not recognize",
  database: "local database commands wait up to 15 seconds for another writer; an exhausted wait returns database-busy and names the selected file",
} as const;

export const SURFACE_SCHEMA_VERSION = 1;

const jsonFlag: CommandFlag = { name: "json", takesValue: false, meaning: "answer with one machine envelope on stdout" };
const keyFlag: CommandFlag = { name: "key", takesValue: true, meaning: "idempotency key — retry with the same key to get the first answer back" };
const dbFlag: CommandFlag = { name: "db", takesValue: true, meaning: "path to the database file (defaults to the installation's)" };
const readerFlags: CommandFlag[] = [
  { name: "as", takesValue: true, meaning: "local account name" },
  { name: "token", takesValue: true, meaning: "local credential" },
];
const repoFlag: CommandFlag = { name: "repo", takesValue: true, meaning: "which repository (repeatable where a command watches several)" };

const operator = (invocation: string, synopsis: string): GuideRow => ({
  invocation,
  synopsis,
  audience: "operator",
  agentMayInvoke: false,
  mutation: "unkeyed",
});
const operatorRead = (invocation: string, synopsis: string): GuideRow => ({
  invocation,
  synopsis,
  audience: "operator",
  agentMayInvoke: false,
  mutation: "none",
});

const GUIDE_ROWS: readonly GuideRow[] = [
  // ---- reports (reads) ----
  {
    invocation: "",
    envelopeCommand: "scan",
    synopsis: "report what is in flight (the no-verb default; scans below the working directory or the connected repositories)",
    audience: "agent",
    agentMayInvoke: true,
    mutation: "none",
    positionals: [{ name: "path", required: false, meaning: "directories to scan instead of the connected set" }],
    flags: [jsonFlag,
      { name: "all", takesValue: false, meaning: "ignore connected repos; scan everything discoverable" },
      { name: "local", takesValue: false, meaning: "branches only — no network" }],
  },
  { invocation: "pulls", synopsis: "report what is waiting on a person", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag] },
  { invocation: "graph", synopsis: "report which work graph is already here", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag] },
  { invocation: "repos", synopsis: "list connected repositories", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag] },
  operator("proposals", "what coordinators proposed over the MCP gateway — list, confirm <id> [--yes], dismiss <id>; confirming runs the plane's own door under your password"),
  { ...operator("connect", "sign in to a Toolroll server and save the connection on this computer"), envelopeCommand: "team connect" },
  operator("chat", "talk to your lead: one conversation across every project; --say sends one message; --follow enables crew updates and --no-follow pauses them; proposals keep their approval requirements"),
  // Unkeyed: --remote with a different URL replaces the project's trusted remote (recorded in the action ledger).
  { invocation: "repos add", synopsis: "add a project: a Git repository, in the console at once; the lead adds with its token; --remote records or replaces its trusted remote", audience: "agent", agentMayInvoke: true, mutation: "unkeyed",
    positionals: [{ name: "path", required: false, meaning: "the repository (default: the one you are in)" }],
    flags: [jsonFlag, { name: "token", takesValue: true, meaning: "the lead token (or TOOLROLL_LEAD_TOKEN)" },
      { name: "remote", takesValue: true, meaning: "an HTTPS or SSH URL without credentials whose main may complete landed work; replaces a different recorded one (owner or an instance operator's lead only)" }],
    notableReasons: ["not-git", "unavailable", "refused", "locked"] },
  { invocation: "repos remove", synopsis: "remove a project from the console and the builder; its tasks and results stay saved", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "path", required: true, meaning: "the repository" }],
    flags: [jsonFlag, { name: "token", takesValue: true, meaning: "the lead token (or TOOLROLL_LEAD_TOKEN)" }],
    notableReasons: ["refused", "locked"] },
  operator("repos add-from-github", "preview, clone from GitHub, and connect - the console onboarding ceremony as a CLI verb"),
  { invocation: "contract", synopsis: "the machine contract: envelope version + capability tokens; --commands dumps this guide", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, { name: "commands", takesValue: false, meaning: "dump the declared command guide" }] },
  ...(["list", "install", "update", "rollback", "remove", "validate"] as const).map(verb => ({
    invocation: `plugin ${verb}`, synopsis: ({ list: "list installed plug-ins", install: "install skills from a GitHub URL or folder", update: "update GitHub plug-ins or reload local folders", rollback: "restore a plug-in's previous version", remove: "remove a plug-in from the active library", validate: "validate a local folder without installing it" })[verb],
    audience: verb === "list" || verb === "validate" ? "agent" as const : "operator" as const,
    agentMayInvoke: verb === "list" || verb === "validate", mutation: verb === "list" || verb === "validate" ? "none" as const : "unkeyed" as const,
    flags: [jsonFlag, dbFlag], ...(verb === "list" ? {} : { positionals: [{ name: verb === "install" ? "github-url|folder" : verb === "validate" ? "folder" : "id", required: verb !== "update", meaning: "plug-in source or installed id" }] }),
  })),
  { invocation: "skills list", synopsis: "name the guides this exact binary serves", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag] },
  { invocation: "skills get", synopsis: "print one guide's markdown (raw on stdout; --json wraps it)", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "name", required: true, meaning: "a guide name from `skills list`" }],
    flags: [jsonFlag], notableReasons: ["unknown-skill", "usage"] },
  {
    invocation: "skills install",
    synopsis: "install or refresh this binary's Toolroll guides for Claude Code; without --claude-code, write the repository-local Agent Skills entry",
    audience: "operator",
    agentMayInvoke: false,
    mutation: "identity-idempotent",
    flags: [jsonFlag,
      { name: "claude-code", takesValue: false, meaning: "install the user-level Claude Code skill" },
      { name: "dir", takesValue: true, meaning: "skill directory (default: ~/.claude/skills/toolroll)" },
      { name: "yes", takesValue: false, meaning: "write the previewed files" },
      { name: "repo", takesValue: true, meaning: "repository for the existing project-local install" },
      { name: "write-context", takesValue: false, meaning: "also add the managed AGENTS.md block for a project-local install" }],
    notableReasons: ["unconfirmed", "foreign-file", "usage"],
  },
  operator("link", "put toolroll on PATH"),
  operator("unlink", "take it off PATH"),
  operator("update", "update to the latest release: verified provenance, live run adoption, backup, rehearsal, health check, automatic restore; --rollback undoes it"),
  { invocation: "release", synopsis: "release Toolroll itself from a branch: gate the exact commit, wait for the owner's approval, check, complete, deploy, merge, tag, publish, Homebrew; rerun to resume",
    audience: "operator", agentMayInvoke: false, mutation: "unkeyed",
    positionals: [{ name: "branch", required: true, meaning: "the pushed branch with an open pull request" }],
    flags: [jsonFlag,
      { name: "repo", takesValue: true, meaning: "the gate checkout the release check runs in (default: this checkout)" },
      { name: "new", takesValue: false, meaning: "release a new commit on the branch, setting the earlier unfinished release aside" },
      { name: "limit", takesValue: true, meaning: "<step>=<minutes>: one waiting step's time limit" },
      { name: "tap", takesValue: true, meaning: "the Homebrew tap, owner/name" },
      { name: "release-gate", takesValue: true, meaning: "<id>: show why an update pause left before a deployment's swap is safe to lift" },
      { name: "yes", takesValue: false, meaning: "with --release-gate: lift that one pause once it is proved; with --recover-deploy: recover" },
      { name: "recover-deploy", takesValue: false, meaning: "put back a deployment that stopped half way: stop only its own proved leftovers, restart the previous service, lift the pause" },
      { name: "stage", takesValue: true, meaning: "with --recover-deploy: the deployment's staging folder" }],
    notableReasons: ["usage", "ambiguous", "drift", "timeout", "check-failed", "ci-failed", "tree-mismatch", "conflict", "mixed-runtime", "gate-held", "after-swap"] },
  operator("demo", "a seeded throwaway sandbox"),

  ...(["list", "pins"] as const).map(action => ({
    invocation: `canvas ${action}`, audience: "agent" as const, agentMayInvoke: true, mutation: "none" as const,
    synopsis: action === "list" ? "list Canvas screens, existing captures and published pin counts" : "read published pins on one Canvas screen",
    flags: [jsonFlag, dbFlag, { ...repoFlag, meaning: "registered project name or full enrolled path" },
      ...(action === "pins" ? [{ name: "screen", takesValue: true, meaning: "screen ID from canvas list" }] : []),
      { name: "token-env", takesValue: true, meaning: "environment variable holding a coordinator token" },
      { name: "token-file", takesValue: true, meaning: "coordinator credential file" }],
  })),
  ...KNOWLEDGE_DESCRIPTORS.map(spec => ({ invocation: `knowledge ${spec.action}`, synopsis: spec.synopsis, audience: "audience" in spec ? spec.audience : "agent" as const, agentMayInvoke: !("audience" in spec), mutation: spec.mutation, flags: spec.flags, ...(spec.takesQuery ? { positionals: [{ name: "query", required: true, meaning: "search text or source file for impact" }] } : {}) })),
  ...MEMORY_DESCRIPTORS.map(spec => ({ invocation: `memory ${spec.action}`, synopsis: spec.synopsis, audience: "audience" in spec ? spec.audience : "agent" as const, agentMayInvoke: !("audience" in spec), mutation: spec.mutation, flags: spec.flags, ...(spec.takesQuery ? { positionals: [{ name: "query", required: true, meaning: "search text, a decision id, or the decision sentence" }] } : {}) })),
  { invocation: CARD_DESCRIPTOR.invocation, synopsis: CARD_DESCRIPTOR.synopsis, audience: "agent" as const, agentMayInvoke: true, mutation: "none" as const, flags: CARD_DESCRIPTOR.flags, positionals: [{ name: "source", required: true, meaning: "which data to show" }] },
  { invocation: "card list", synopsis: "list registered declarative TUI panels (~/.toolroll/panels.toml) and their live card previews (read only)", audience: "agent" as const, agentMayInvoke: true, mutation: "none" as const, flags: [jsonFlag, { name: "list", takesValue: false, meaning: "list registered declarative panels" }] },
  { invocation: "card remove", synopsis: "remove a declarative TUI panel from ~/.toolroll/panels.toml by id", audience: "operator" as const, agentMayInvoke: false, mutation: "identity-idempotent" as const, positionals: [{ name: "id", required: true, meaning: "panel id slug to remove" }], flags: [jsonFlag, { name: "remove", takesValue: true, meaning: "panel id slug to remove" }] },
  ...FLAKY_DESCRIPTORS.map(spec => ({ invocation: `flaky ${spec.action}`, synopsis: spec.synopsis, audience: "agent" as const, agentMayInvoke: true, mutation: spec.mutation, flags: spec.flags, ...(spec.takesQuery ? { positionals: [{ name: "identity", required: true, meaning: "a row's key from flaky list" }] } : {}) })),
  // Flow writes carry an approver's credential: an agent runs them only as the person asked, after showing the preview.
  // Letting a flow run on its own raises authority: the owner's own password ceremony, never an agent's act.
  ...FLOWS_DESCRIPTORS.map(spec => ({ invocation: `flows ${spec.action}`, synopsis: spec.synopsis, audience: "audience" in spec ? spec.audience : "agent" as const, agentMayInvoke: !("audience" in spec), mutation: spec.mutation, flags: spec.flags,
    ...("positionals" in spec ? { positionals: spec.positionals.map(name => ({ name, required: true, meaning: name === "flow" ? "a flow id from flows list" : name === "card" ? "a card id from flows show" : name === "on|off" ? "on signs the grant, off revokes it" : "a trigger id from flows show, or for trigger add its settings as JSON, a JSON file, or -" })) } : {}) })),
  ...ROADMAP_DESCRIPTORS.map(spec => ({
    invocation: `roadmap ${spec.action}`,
    synopsis: spec.synopsis,
    audience: "audience" in spec ? spec.audience : "agent" as const,
    agentMayInvoke: !("audience" in spec),
    mutation: spec.mutation,
    flags: spec.flags,
    ...("positionals" in spec
      ? {
          positionals: spec.positionals.map(name => ({
            name,
            required: true,
            meaning: name === "id" ? "roadmap item id (rm-<n>)"
              : name === "task" ? "Toolroll task id"
              : name === "title" ? "short item title"
              : name === "file" ? "path to a Markdown file to import"
              : "comment body text",
          })),
        }
      : {}),
  })),
  ...MAP_DESCRIPTORS.map(spec => ({ invocation: spec.action === "" ? "map" : `map ${spec.action}`, synopsis: spec.synopsis, audience: "audience" in spec ? spec.audience as "operator" : "agent" as const, agentMayInvoke: !("audience" in spec), mutation: spec.mutation, flags: spec.flags, ...(spec.positional === null ? {} : { positionals: [{ name: "target", required: true, meaning: spec.positional }] }) })),
  ...MODELS_DESCRIPTORS.map(spec => ({ invocation: `models ${spec.action}`, synopsis: spec.synopsis, audience: "agent" as const, agentMayInvoke: true, mutation: spec.mutation, flags: spec.flags, ...(spec.takesQuery ? { positionals: [{ name: "target", required: true, meaning: "positional" in spec ? spec.positional : "the CLI to update, or on/off" }] } : {}) })),

  // ---- the queue (agent surface) ----
  { invocation: "status", synopsis: "running work, queued reasons, results to review, the latest release check and plan windows", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "needs", synopsis: "one line per item waiting on a person, with a deep console link to open and approve or review", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, dbFlag, repoFlag, { name: "limit", takesValue: true, meaning: "maximum items to return (1–100; default 50)" }] },
  { invocation: 'health', synopsis: 'recent server latency, event-loop delay, SQLite writes and live streams from the saved connection; instance operators only', audience: 'agent', agentMayInvoke: true, mutation: 'none', flags: [jsonFlag, { name: 'profile', takesValue: true, meaning: 'saved server connection' }] },
  { invocation: "integrations", synopsis: "every integration as Connected, Not set up or Broken, with its last success and error, what uses it and what to do; --saved skips new checks; never a secret", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, dbFlag, { name: "saved", takesValue: false, meaning: "show the last checks without checking again" }] },
  { invocation: "ready", synopsis: "what could be dispatched right now (rows carry reservedFor)", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "brief", synopsis: "the lead's catch-up from the local database; --since <duration|ISO> returns finished, failed, needsYou, and spend", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, dbFlag, repoFlag, { name: "since", takesValue: true, meaning: "window start as a relative duration (12h, 24h, 7d) or ISO timestamp" }] },
  { invocation: "gaps", synopsis: "requirement gaps blocking dispatch", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag, repoFlag] },
  { invocation: "grants", synopsis: "list authority grants", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "audit", synopsis: "what people did on this server with their API tokens, newest first: when, who, which token, from the CLI (api) or an agent (mcp), the command or tool, the project and the outcome (ok, refused, error); an approver sees everyone in their projects, anyone else only themselves",
    audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, dbFlag,
      { name: "person", takesValue: true, meaning: "only this person's actions" },
      { name: "token", takesValue: true, meaning: "only actions with the token of this name (on the server's own machine)" },
      { name: "token-name", takesValue: true, meaning: "the same, where --token would be a credential (remotely)" },
      { name: "source", takesValue: true, meaning: "api (the CLI) or mcp (an agent)" },
      { name: "since", takesValue: true, meaning: "only the last N days, as Nd (7d)" },
      { name: "limit", takesValue: true, meaning: "actions per page (default 20, at most 100)" },
      { name: "cursor", takesValue: true, meaning: "the nextCursor of the previous page" }] },
  { invocation: "sync", synopsis: "refresh external-tracker mirrors and deliver write-backs — safe to run; fails closed", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    flags: [jsonFlag, dbFlag, repoFlag], notableReasons: ["no-op", "external"] },

  { invocation: "task add", synopsis: "queue work", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "title", required: true, meaning: "one line of what to do" }],
    flags: [
      { name: "planning", takesValue: true, meaning: "auto, preset or dynamic" },
      { name: "communication", takesValue: true, meaning: "auto, isolated or crew" },
      jsonFlag, dbFlag, keyFlag,
      { name: "goal", takesValue: true, meaning: "what to accomplish; also the manual-review acceptance criterion" },
      { name: "body", takesValue: true, meaning: "alias for --goal" },
      { name: "plan", takesValue: false, meaning: "request a plan before coding" },
      { name: "just-code", takesValue: false, meaning: "skip planning" },
      { name: "backend", takesValue: true, meaning: "external tracker (title only)" },
      { name: "id", takesValue: true, meaning: "choose the task id" },
      { name: "repo", takesValue: true, meaning: "which repository the task belongs to" },
      { name: "report", takesValue: false, meaning: "a scout task: the deliverable is a report, never a branch" },
      { name: "replaces", takesValue: true, meaning: "the task this one replaces: it is cancelled and reads \"Replaced by <id>\"" },
      { name: "token", takesValue: true, meaning: "a lead token: filed as the lead, so it pings nobody" },
      { name: "checks", takesValue: true, meaning: "quick|full|off: this task's checks, overriding the project's level (\"skip the tests\" is off)" }],
    notableReasons: ["duplicate", "usage", "unknown-task", "unauthenticated"] },
  { invocation: "task new", synopsis: "start a small task at a terminal: shows the exact terms, then Build now? is your approval", audience: "operator", agentMayInvoke: false, mutation: "unkeyed",
    positionals: [{ name: "words", required: false, meaning: "what should change" }],
    flags: [
      { name: "planning", takesValue: true, meaning: "auto, preset or dynamic" },
      { name: "communication", takesValue: true, meaning: "auto, isolated or crew" },
      dbFlag,
      { name: "repo", takesValue: true, meaning: "the project" },
      { name: "as", takesValue: true, meaning: "the approver" },
      { name: "token", takesValue: true, meaning: "their password" },
      { name: "from", takesValue: true, meaning: "a github.com issue or pull request of this project: quoted, then filed for your approval" },
      { name: "preview", takesValue: false, meaning: "the terminal UI's own: the exact terms, nothing started" },
      { name: "build", takesValue: true, meaning: "the terminal UI's own: Build on those terms" },
      { name: "digest", takesValue: true, meaning: "the terms the person read" }],
    notableReasons: ["person-only", "usage"] },
  { invocation: "task keep", synopsis: "a fast start that grew: propose a plan for its exact commit, for you to approve", audience: "operator", agentMayInvoke: false, mutation: "unkeyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, { name: "as", takesValue: true, meaning: "the approver" }, { name: "token", takesValue: true, meaning: "their password" }],
    notableReasons: ["usage", "refused"] },
  { invocation: "task ask", synopsis: "hand a task to a person: one message saying why, and the task is theirs", audience: "agent", agentMayInvoke: true, mutation: "unkeyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag,
      { name: "person", takesValue: true, meaning: "who to ask (someone who can see the task's project)" },
      { name: "why", takesValue: true, meaning: "what they need to do, one line" },
      { name: "token", takesValue: true, meaning: "the lead token (or TOOLROLL_LEAD_TOKEN)" }],
    notableReasons: ["unknown-task", "unknown-person", "unplaced", "unauthenticated"] },
  { invocation: "task checks", synopsis: "run checks on the task's latest result, on its exact commit, now; a pass upgrades its status and a failure stays visible",
    audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "task", required: true, meaning: "any version of the task" }],
    flags: [jsonFlag, dbFlag, { name: "level", takesValue: true, meaning: "quick (default) or full" }],
    notableReasons: ["no-result", "no-check", "checks-failed"] },
  { invocation: "task ship", synopsis: "the task's pull request checks as last observed for its head: each check's state and how long it took",
    audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "task", required: true, meaning: "any version of the task" }], flags: [jsonFlag, dbFlag],
    notableReasons: ["unknown-task", "no-pull-request"] },
  { invocation: "task ready", synopsis: "Can I merge? The task's checklist from Toolroll's records, each blocker with the act that clears it (Run checks, Retry, Ask the agent to fix)",
    audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "task", required: true, meaning: "any version of the task" }], flags: [jsonFlag, dbFlag],
    notableReasons: ["unknown-task"] },
  { invocation: "task add-tests", synopsis: "file a small task to write tests for the task's latest change; it waits for approval like any task",
    audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "task", required: true, meaning: "any version of the task" }], flags: [jsonFlag, dbFlag],
    notableReasons: ["no-result"] },
  { invocation: "task list", synopsis: "a page of saved task status", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag, dbFlag, { name: "state", takesValue: true, meaning: "queued|running|done|failed|cancelled" },
      { name: "view", takesValue: true, meaning: "all|needs-you|running|completed|archived" },
      { name: "limit", takesValue: true, meaning: "page size, 1–100; default 40" },
      { name: "cursor", takesValue: true, meaning: "nextCursor from the previous response" },
      { name: "repo", takesValue: true, meaning: "filter to one project" }] },
  { invocation: "task show", synopsis: "one task in full", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "id", required: true, meaning: "the task" }], flags: [jsonFlag, dbFlag], notableReasons: ["unknown-task"] },
  { invocation: "check-progress", synopsis: "current or final approved check progress", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "run", required: true, meaning: "the build run" }], flags: [jsonFlag, dbFlag], notableReasons: ["unknown-run", "no-progress"] },
  { invocation: "read", synopsis: "print a task, run, chat thread or Page", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "thing", required: true, meaning: "task:id, run:number, thread:key or page:slug" }, { name: "id", required: false, meaning: "ID when the kind is a separate word" }],
    flags: [jsonFlag, dbFlag, ...readerFlags, repoFlag, { name: "cursor", takesValue: true, meaning: "earlier messages from nextCursor" }] },
  { invocation: "wait", synopsis: "wait for a task, run, thread or release to reach a state", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "thing", required: false, meaning: "kind or kind:id when --for names only the state" }, { name: "id", required: false, meaning: "ID after a separate kind" }],
    flags: [jsonFlag, dbFlag, ...readerFlags, { name: "for", takesValue: true, meaning: "kind:id:state, for example task:labels:ready" },
      { name: "timeout", takesValue: true, meaning: "seconds to wait, zero checks once, timeout exits 2" }], notableReasons: ["timeout", "failed"] },
  { invocation: "task wait", synopsis: "wait for the current attempt to finish or need a person", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "id", required: true, meaning: "the task" }], flags: [jsonFlag, dbFlag,
      { name: "timeout", takesValue: true, meaning: "stop waiting after this many seconds" }], notableReasons: ["unknown-task", "timeout", "failed", "needs-person"] },
  { invocation: "project show", synopsis: "show the saved local project and optional credential-file reference", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "project use", synopsis: "select an exact saved checkout; grants no project or execution authority", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "path", required: true, meaning: "exact saved project checkout path" }], flags: [jsonFlag, dbFlag, { name: "token-file", takesValue: true, meaning: "optional existing scoped coordinator credential file; saves only its path" }] },
  ...(['complete', 'revise'] as const).map(action => ({
    invocation: `task ${action}`, synopsis: action === 'complete' ? 'mark the exact inspected result complete; checks and permissions remain unchanged' : 'request a same-task revision using explicit feedback; existing approval terms apply',
    audience: 'agent' as const, agentMayInvoke: true, mutation: 'identity-idempotent' as const,
    positionals: [{ name: 'task', required: true, meaning: 'task or assignment id' }],
    flags: [jsonFlag, dbFlag,
      { name: 'token-env', takesValue: true, meaning: 'scoped coordinator credential environment variable' },
      { name: 'token-file', takesValue: true, meaning: 'scoped coordinator credential file; defaults to selected project reference' },
      ...(action === 'complete' ? [{ name: 'digest', takesValue: true, meaning: 'exact receipt from assignment show; required for JSON or scoped agents' },
        { name: 'pull-request', takesValue: false, meaning: "also open the result's pull request from that commit, as the console's Complete does; an approver's sign-in (--as/--token), never a scoped credential; refuses with pull-requests-off and the setup command" },
        // Local-owner slice 1: the terminal UI's Accept, for the laptop's local owner only (no password).
        { name: 'run', takesValue: true, meaning: "the terminal's local owner: the exact build of the result read; required there with --digest" },
        { name: 'checked', takesValue: false, meaning: "the terminal's local owner: you checked the result yourself; required when it owes your own check" },
        { name: 'reason', takesValue: true, meaning: "the terminal's local owner: why you accept a result whose requirement isn't shown; required for an exception" }]
        : [{ name: 'feedback', takesValue: true, meaning: 'specific requested change' }, { name: 'run', takesValue: true, meaning: 'exact result run; defaults to current result' }, { name: 'source', takesValue: true, meaning: 'exact scope digest; defaults to current terms' }, { name: 'key', takesValue: true, meaning: '32 hexadecimal characters for exact replay; defaults to a stable feedback identity' }]),
    ],
  })),
  { invocation: "task merge", synopsis: "merge the task's pull request once its checks pass — the console's Merge, behind the approver's password; the project's method (squash by default), branch deleted, recorded in the ledger",
    audience: "operator", agentMayInvoke: false, mutation: "identity-idempotent",
    positionals: [{ name: "task", required: true, meaning: "any version of the task" }],
    flags: [jsonFlag, dbFlag, { name: "as", takesValue: true, meaning: "the approver merging" }, { name: "token", takesValue: true, meaning: "their password" },
      { name: "anyway", takesValue: false, meaning: "merge a Quick or Off result without waiting for its full check" }],
    notableReasons: ["usage", "not-an-approver", "full-checks"] },
  ...(["show", "updates", "claim", "check", "brief", "inbox", "ack"] as const).map(action => ({
    invocation: `assignment ${action}`,
    synopsis: action === "show" ? "read the root, current work, owner and exact receipt"
      : action === "updates" ? "read the history of handoffs sent to people after a cursor; delivers nothing — receive updates with assignment inbox"
      : action === "claim" ? "record lead ownership; with the lead token the task reads \"<the lead's name> is on it\" and leaves Needs you until done, handed over, or 2 hours idle; grants no approval or execution authority"
      : action === "brief" ? "catch up from current assignments and project knowledge in the local database"
      : action === "inbox" ? "receive or replay a saved batch of lead status updates"
      : action === "ack" ? "acknowledge delivery of an inbox batch; leaves task completion unchanged"
      : "acknowledge the exact ready receipt as its lead; accepts no proof and deploys nothing",
    audience: "agent" as const, agentMayInvoke: true,
    mutation: action === "claim" || action === "check" || action === "inbox" || action === "ack" ? "identity-idempotent" as const : "none" as const,
    ...(["show", "claim", "check"].includes(action) ? { positionals: [{ name: "task", required: true, meaning: "any task in the assignment's existing correction chain" }] } : {}),
    flags: [jsonFlag, dbFlag,
      { name: "token-env", takesValue: true, meaning: "explicit environment variable containing a coordinator token; required for claim/check/inbox/ack unless token-file is used" },
      { name: "token-file", takesValue: true, meaning: "explicit coordinator token file; cannot be combined with token-env" },
      ...(action === "updates" ? [{ name: "after", takesValue: true, meaning: "last processed admitted update cursor; defaults to 0" }, { name: "limit", takesValue: true, meaning: "page size from 1 to 100; defaults to 50" }] : []),
      ...(action === "check" ? [{ name: "digest", takesValue: true, meaning: "exact current receipt digest from assignment show" }] : []),
      ...(action === "brief" ? [{ name: "repo", takesValue: true, meaning: "project to include within the credential's access" }, { name: "limit", takesValue: true, meaning: "assignment count from 1 to 25; defaults to 10" }] : []),
      ...(action === "inbox" || action === "ack" ? [{ name: "consumer", takesValue: true, meaning: "stable lowercase name for this lead's delivery cursor" }] : []),
      ...(action === "inbox" ? [{ name: "limit", takesValue: true, meaning: "batch size from 1 to 100; defaults to 10" }] : []),
      ...(action === "ack" ? [{ name: "batch", takesValue: true, meaning: "exact batch ID returned by assignment inbox" }] : []),
    ],
  })),
  operator("task state", "set a task's state by hand — an operator correction, not a workflow step (--replaced-by <id> with cancelled)"),
  operator("lead token", "mint the lead's credential behind your password (--revoke ends it): its own work pings nobody"),
  operator("grok connect", "mint a scoped, revocable Grok Bot credential behind your password and save it to a private 0600 file (never printed)"),
  operator("grok disconnect", "revoke your Grok Bot credential immediately behind your password and remove its private file"),
  { invocation: "grok status", synopsis: "whether Grok Bot is connected, who it acts via, when it was last used, and its allowed/forbidden scope (never prints the credential)", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "lead say", synopsis: "as the lead: one short message in its person's chat under the lead's name (Settings → Lead); several within two minutes are one message",
    audience: "agent", agentMayInvoke: true, mutation: "unkeyed",
    positionals: [{ name: "text", required: true, meaning: "one short line in plain words" }],
    flags: [jsonFlag, dbFlag,
      { name: "task", takesValue: true, meaning: "the task it is about" },
      { name: "token", takesValue: true, meaning: "the lead token (or TOOLROLL_LEAD_TOKEN)" }],
    notableReasons: ["usage", "unknown-task", "unauthenticated"] },
  { invocation: "task block", synopsis: "make one task wait for another", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the waiting task" }],
    flags: [jsonFlag, dbFlag, keyFlag, { name: "on", takesValue: true, meaning: "the blocker's id" }],
    notableReasons: ["unknown-task"] },
  { ...operator("task unblock", "remove a task dependency as an instance operator"), mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the waiting task" }],
    flags: [jsonFlag, dbFlag, keyFlag, ...readerFlags, { name: "on", takesValue: true, meaning: "the blocker's id" }],
    notableReasons: ["unknown-task", "not-waiting", "refused"] },
  { invocation: "task next", synopsis: "move a task to the front of ITS queue (scheduling only; approval still required)", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag, { name: "undo", takesValue: false, meaning: "back to filing order" }],
    notableReasons: ["unknown-task", "claimed"] },
    { ...operator("task steer", "one credentialed note for the task's agent — a running Claude build gets it in seconds, another running build reads it when it next checks for notes, otherwise the next attempt does; --now pauses the running Claude build first; steering speaks with the operator's voice"),
      mutation: "keyed", positionals: [{ name: "id", required: true, meaning: "the task" }],
      flags: [jsonFlag, keyFlag, { name: "note", takesValue: true, meaning: "the note for the task’s agent" }] },
    { invocation: "task log", synopsis: "tail a task's live or finished agent output (--follow, --sub, --lines)", audience: "agent", agentMayInvoke: true, mutation: "none",
      positionals: [{ name: "id", required: true, meaning: "the task" }],
      flags: [jsonFlag, dbFlag, { name: "follow", takesValue: false, meaning: "stream appended output while running" }, { name: "sub", takesValue: false, meaning: "read subagent helper output" }, { name: "lines", takesValue: true, meaning: "maximum trailing lines to display" }],
      notableReasons: ["unknown-task", "usage"] },
    { invocation: "task send", synopsis: "send a live message or steering note directly to a task's agent", audience: "operator", agentMayInvoke: false, mutation: "keyed",
      positionals: [{ name: "id", required: true, meaning: "the task" }, { name: "note", required: true, meaning: "message for the agent" }],
      flags: [jsonFlag, dbFlag, keyFlag, { name: "note", takesValue: true, meaning: "message text (optional if given positionally)" }],
      notableReasons: ["unknown-task", "task-finished", "usage"] },
    { invocation: "task handoff", synopsis: "hand a task's live worktree and compact Handoff Packet to another coding agent", audience: "operator", agentMayInvoke: false, mutation: "keyed",
      positionals: [{ name: "id", required: true, meaning: "the task" }],
      flags: [jsonFlag, dbFlag, keyFlag, { name: "to", takesValue: true, meaning: "target agent provider (claude, codex, gemini, ...)" }, { name: "model", takesValue: true, meaning: "optional target model id" }, { name: "note", takesValue: true, meaning: "handoff instructions for the receiving agent" }],
      notableReasons: ["unknown-task", "invalid-agent", "task-finished", "usage"] },
    { invocation: "task attach", synopsis: "attach to a task's active run, worktree status, and live output stream", audience: "operator", agentMayInvoke: false, mutation: "none",
      positionals: [{ name: "id", required: true, meaning: "the task" }],
      flags: [jsonFlag, dbFlag, { name: "lines", takesValue: true, meaning: "initial trailing lines to display" }],
      notableReasons: ["unknown-task", "usage"] },
    operator("task pause", "stop a running Claude build's current turn and keep the build (--run <id> names the attempt): its next note continues it; never a stop"),
    operator("task continue", "resume a paused Claude build where it stopped, without a note (--run <id> names the attempt)"),
  { invocation: "task assign", synopsis: "reserve a task for one worker, or return it to the shared queue", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag,
      { name: "runner", takesValue: true, meaning: "the worker to reserve for" },
      { name: "anyone", takesValue: false, meaning: "back to the shared queue" }],
    notableReasons: ["unknown-task", "claimed"] },
  { invocation: "task scope", synopsis: "state what success is; approval binds to this exact statement", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag,
      { name: "goal", takesValue: true, meaning: "what success is" },
      { name: "acceptance", takesValue: true, meaning: "required: <statement>|<evidence,kinds> (check,screenshot,changed-path,manual-review); separate criteria with semicolons" },
      { name: "not", takesValue: true, meaning: "explicitly out of scope" },
      { name: "touches", takesValue: true, meaning: "comma-separated paths this may change" },
      { name: "budget-usd", takesValue: true, meaning: "spend ceiling for the build" }],
    notableReasons: ["unknown-task"] },
  { invocation: "task plan", synopsis: "ask for a plan document (a planning session drafts; a person approves)", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag,
      { name: "provider", takesValue: true, meaning: "pin which provider plans THIS task (plan phase only)" },
      { name: "model", takesValue: true, meaning: "the pinned plan model, riding --provider" },
      // Local-owner slice 2: the terminal UI's plan request, for the laptop's local owner only (no password, no pins).
      { name: "digest", takesValue: true, meaning: "the terminal's local owner: the exact planning source read; required there, and --provider/--model are refused" },
      // Plan again (the stranger test, round 10): the same act, after a planning incident, bound to the incident read.
      { name: "incident", takesValue: true, meaning: "the terminal's local owner: plan again after this planning incident (the plan failed its checks)" }],
    notableReasons: ["unknown-task"] },
  { invocation: "task hold", synopsis: "park a task with a reason", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag,
      { name: "reason", takesValue: true, meaning: "why it waits" },
      { name: "until", takesValue: true, meaning: "ISO time to resurface" }],
    notableReasons: ["unknown-task", "held"] },
  { invocation: "task unhold", synopsis: "release a hold", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag], notableReasons: ["unknown-task", "not-yours"] },
  { invocation: "task require", synopsis: "name the capabilities a task needs before dispatch", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag, { name: "require", takesValue: true, meaning: "comma-separated capability keys" }],
    notableReasons: ["unknown-task"] },
  operator("task approve", "the yes — nothing builds without one; binds to the scope digest"),
  operator("task requeue", "exit a stall: incidents resolved, strikes cleared, queued again"),
  operator("task regate", "explicitly rerun the approved check on the last exact commit — no agent or automatic retry"),
  { invocation: "task review", synopsis: "read a task's compact result packet with --brief, or a run's automatic findings without it", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "id", required: true, meaning: "task id with --brief; run id otherwise" }],
    flags: [jsonFlag, dbFlag,
      { name: "brief", takesValue: false, meaning: "saved conclusion, changed files, checks, findings, screenshots, plan and next actions; missing fields say not recorded" },
      { name: "run", takesValue: true, meaning: "with --brief, select an exact finished attempt instead of the latest" },
      { name: "all", takesValue: false, meaning: "include LOW findings within the compact packet's limit; extra findings are counted" },
      { name: "token", takesValue: true, meaning: "the lead token (or TOOLROLL_LEAD_TOKEN)" }],
    notableReasons: ["usage", "unauthenticated", "not-found"] },
  { ...operator("task accept", "accept a result: --finish (or --digest <receipt>) is exactly task complete's completion of the exact receipt; --despite \"<reason>\" records an acceptance with limitations and never completes; a bare call refuses"),
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, { name: "finish", takesValue: false, meaning: "accept the result and finish the task: task complete's exact-receipt completion; --json and scoped agents pass --digest" },
      { name: "digest", takesValue: true, meaning: "the exact receipt from assignment show; accepts and finishes exactly that result" },
      { name: "despite", takesValue: true, meaning: "accept with this reason, without finishing; never combines with --finish or --digest (--note is its alias)" }],
    notableReasons: ["usage", "unknown-task", "no-run", "not-ready"] },
  { ...operator("task land", "put accepted work on the project's own branch when it has no pull requests: bare shows exactly what lands where; --yes --key <preview-key> lands it as one new commit on top; --undo reverts that commit with a new one"),
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, { name: "into", takesValue: true, meaning: "land on this branch instead of the recorded one (the yes records it)" },
      { name: "undo", takesValue: false, meaning: "revert the landing with a new commit on the branch" },
      { name: "yes", takesValue: false, meaning: "land it; needs --key" },
      { name: "key", takesValue: true, meaning: "the key the bare call showed: what lands is what you read" }],
    notableReasons: ["usage", "not-complete", "checks", "dirty", "moved", "occupied", "stale"] },
  operator("task repair", "inspect or approve a repair draft; --yes starts the repair a failed check is waiting for, under the normal plan approval"),
  operatorRead("task handover", "where a task stands, from Toolroll's records: revision, decisions, rejected approaches, open findings, checks and the next action"),
  operator("task before-after", "before-and-after evidence: read it, save a failing result, or rerun the same check on the latest commit with no agent"),
  operator("task failing-first", "ask a bug fix's next attempt to write a failing test first (on|off); shown in the result as the agent's report"),
  operatorRead("finding list", "findings still waiting on someone, or every finding of --task <id>"),
  operatorRead("finding show", "one finding: its text, evidence and how it stands"),
  operator("finding send", "send a finding to the task that owns the code; the owner must accept it or reject it with a reason"),
  operator("finding resend", "send an answered finding back, one more round; past the limit it goes to a person"),
  operator("finding close", "a person's decision on a finding"),
  operatorRead("captures list", "what providers said when attempts failed, the ones mentioning limits first; nothing routes on these"),
  operatorRead("captures show", "one saved provider failure"),
  operatorRead("captures export", "one saved provider failure as a fixture"),
  operator("captures mark", "a person's reading of a capture: exhausted or not-exhausted"),
  operator("task route", "which configured agents plan, build and repair this task; phase and size changes require renewed approval"),
  operator("task reopen", "resume external work its tracker closed and has been SEEN open again"),
  operator("task stop", "stop ONE exact live attempt (--run <id>): durable before any process is signalled, answers 'stopping' until its own processes are established gone; work, branch, and evidence preserved; no strike, no retry"),
  { ...operator("task archive", "put tasks away (a person's act): out of every list, count and nudge, history and approvals kept; nothing claims, approves or dispatches them until restored"),
    positionals: [{ name: "id", required: true, meaning: "one or more tasks (any version: the whole family goes)" }],
    flags: [jsonFlag, dbFlag, { name: "reason", takesValue: true, meaning: "why, shown on the task page" }], notableReasons: ["unknown-task", "not-an-approver"] },
  { ...operator("task restore", "bring put-away tasks back exactly as they were (a person's act)"),
    positionals: [{ name: "id", required: true, meaning: "one or more put-away tasks" }], flags: [jsonFlag, dbFlag], notableReasons: ["unknown-task", "not-an-approver"] },
  { ...operator("task tidy", "Put away old tasks: --preview lists what would go and why (read-only), --apply --digest <d> puts away exactly that list (a person's act)"),
    flags: [jsonFlag, dbFlag, { name: "preview", takesValue: false, meaning: "show the list and the digest; changes nothing" },
      { name: "apply", takesValue: false, meaning: "put away exactly the previewed list (needs --digest)" },
      { name: "digest", takesValue: true, meaning: "the digest --preview printed" },
      { name: "days", takesValue: true, meaning: "also finished tasks untouched this many days (1–365, default 14)" },
      { name: "except", takesValue: true, meaning: "comma-separated tasks from the list to leave out" }],
    notableReasons: ["usage", "not-an-approver", "empty"] },
  { ...operator("task move-to-roadmap", "move non-running tasks to the Roadmap (a person's act): creates a new Inbox item or links to --item rm-N; bare previews with a digest, --yes applies (bulk requires --digest)"),
    positionals: [{ name: "id", required: true, meaning: "one or more tasks (any version: the whole family moves)" }],
    flags: [jsonFlag, dbFlag,
      { name: "item", takesValue: true, meaning: "existing Roadmap item (rm-N) to link instead of creating a new Inbox item" },
      { name: "reason", takesValue: true, meaning: "note recorded on the move and carried to a new item" },
      { name: "yes", takesValue: false, meaning: "apply the previewed move (a person's act)" },
      { name: "digest", takesValue: true, meaning: "the digest the preview printed; required when moving multiple tasks" }],
    notableReasons: ["usage", "unknown-task", "not-an-approver", "changed"] },
  operator("run settle", "have Toolroll check again whether a finished run stopped: it looks at this computer's processes itself, stops only leftovers proven the run's, and settles the run when none is left (nobody vouches; --why is ignored)"),
  operator("task resume", "resume the exact stopped attempt (--run <id>): refuses until it is quiescent, lifts only that stop's hold, approves nothing — the next pass re-proves the scope and inherits the draft with fresh proof"),

  // ---- leases (runner surface) ----
  { invocation: "claim", synopsis: "take one ready, approved task; answers with a lease", audience: "agent", agentMayInvoke: true, mutation: "keyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, keyFlag,
      { name: "runner", takesValue: true, meaning: "your registered worker name" },
      { name: "token", takesValue: true, meaning: "the worker's token" },
      { name: "ttl", takesValue: true, meaning: "lease seconds" }],
    notableReasons: ["held", "fenced", "unapproved", "reserved", "external", "claimed", "not-ready", "closed"] },
  { invocation: "heartbeat", synopsis: "still working; extends the lease", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "lease", required: true, meaning: "the lease id" }],
    flags: [jsonFlag, dbFlag], notableReasons: ["not-leased", "fenced", "closed"] },
  { invocation: "worker release", synopsis: "done with it; fenced if superseded", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent",
    positionals: [{ name: "lease", required: true, meaning: "the lease id" }],
    flags: [jsonFlag, dbFlag], notableReasons: ["not-leased", "fenced"] },
  { invocation: "reap", synopsis: "release every lease that ran out", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent", flags: [jsonFlag, dbFlag] },
  { invocation: "tick", synopsis: "one unattended pass: claim, build in a leased worktree, commit to a branch — never pushes", audience: "agent", agentMayInvoke: true, mutation: "unkeyed",
    flags: [jsonFlag, dbFlag, repoFlag,
      { name: "runner", takesValue: true, meaning: "your registered worker name" },
      { name: "token", takesValue: true, meaning: "the worker's token" },
      { name: "max", takesValue: true, meaning: "tasks this pass (default 1)" },
      { name: "base", takesValue: true, meaning: "base ref for first attempts" }],
    notableReasons: ["empty", "fenced"] },
  { invocation: "build", synopsis: "build one claimed task directly (the piece tick automates)", audience: "agent", agentMayInvoke: true, mutation: "unkeyed",
    positionals: [{ name: "id", required: true, meaning: "the task" }],
    flags: [jsonFlag, dbFlag, repoFlag], notableReasons: ["not-leased", "unapproved"] },
  { invocation: "reconcile", synopsis: "recover what the last stretch left behind — safe to repeat", audience: "agent", agentMayInvoke: true, mutation: "identity-idempotent", flags: [jsonFlag, dbFlag, repoFlag] },

  // ---- reads over shared machinery ----
  { invocation: "runner list", synopsis: "registered workers", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "coordinator list", synopsis: "MCP filing credentials and their limits", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "approver list", synopsis: "who can say yes (names only)", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "cap list", synopsis: "recorded capabilities", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag, repoFlag] },
  { invocation: "outbox list", synopsis: "queued notifications", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "incident list", synopsis: "open incidents", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "config show", synopsis: "phase and spend configuration", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag, repoFlag] },
  { invocation: "setup show", synopsis: "installation setup", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "verify show", synopsis: "the repository's check level, its approved full and quick commands, and a suggested quick command", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag, repoFlag] },
  { invocation: "intake show", synopsis: "intake configuration", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "providers", synopsis: "which agent providers this binary can drive, and their transports; --report records this machine's readiness under its runner", audience: "agent", agentMayInvoke: true, mutation: "none",
    flags: [jsonFlag,
      { name: "report", takesValue: false, meaning: "record readiness observations under --runner" },
      { name: "runner", takesValue: true, meaning: "the registered worker name reporting" },
      { name: "token", takesValue: true, meaning: "that worker's token" }] },
  { invocation: "template list", synopsis: "work templates: tasks and scheduled flows", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "template show", synopsis: "one template", audience: "agent", agentMayInvoke: true, mutation: "none",
    positionals: [{ name: "name", required: true, meaning: "the template" }], flags: [jsonFlag, dbFlag] },
  { invocation: "webhook status", synopsis: "connected messaging services", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },
  { invocation: "publish status", synopsis: "publication and merge-grant state", audience: "agent", agentMayInvoke: true, mutation: "none", flags: [jsonFlag, dbFlag] },

  // ---- operator ceremonies and infrastructure (listed, detail-free) ----
  operator("approver add", "mint the credential that lets a person say yes"),
  operator("runner register", "register a worker bound to its repositories; its token is shown once"),
  operator("runner retire", "retire a worker"),
  operator("runner bind", "replace which repositories a worker may build in"),
  operator("runner capacity", "set how many tasks a worker runs at once; running work carries on, the new number applies at the next claim"),
  operator("project checks", "show or set a project's batch checks (--batch on|off, off by default): results that finish within 10 minutes share one full check on a temporary batch commit; nothing is merged into a real branch"),
  operator("project check-access", process.platform !== "win32" ? "choose whether project checks can use model and GitHub sign-ins on this computer and the network" : "show or set how far a project's checks reach: sandboxed (the default), with model and GitHub sign-ins, or not sandboxed; an instance operator widens it with a password typed now"),
  operator("project concurrency", "set how many of a project's tasks build at once (default 2, never past the worker's capacity); running work carries on"),
  operator("project fallback", "show or set a project's fallback agents for when an agent runs out of its plan; turning on paid fallback takes your password"),
  operator("coordinator mint", "mint the MCP filing credential — repo-bound, rate-limited, token shown once"),
  operator("coordinator revoke", "revoke an MCP filing credential"),
  { ...operator("mcp", "serve the MCP gateway over stdio — the coordinator credential is the only key it accepts"),
    flags: [dbFlag, jsonFlag, { name: "token-file", takesValue: true, meaning: "coordinator credential file (mode 0600); else TOOLROLL_COORDINATOR" },
      { name: "tools", takesValue: true, meaning: "`all` lists every tool and drops the lookup tools, so a client's rules by tool name cover each one; left out, the short list" }] },
  operator("cap add", "record a capability"),
  operator("outbox deliver", "deliver queued notifications"),
  operator("peek", "watch live agents in the terminal — one pane per open run; --tmux opens a window per run"),
  operator("incident resolve", "resolve an incident"),
  operator("decide", "read and ANSWER parked decisions — answering is a person's act"),
  operatorRead("keys status", "which provider API keys are stored — never the values"),
  operator("keys set", "store a provider's API key as a private file — piped or --key-file, never on the command line"),
  operator("keys clear", "remove a stored provider key (kept only as a fallback; a subscription-mode provider is unaffected)"),
  operatorRead("keys verify", "check a stored key against its provider live — spends no tokens"),
  operator("keys auth", "choose subscription vs API key for a provider (subscription is the default; the key is kept as fallback)"),
  operatorRead("people list", "everyone who can sign in, their standing, and the open invites"),
  operator("people invite", "mint a single-use sign-in link for one person — their powers are pinned when you mint, never after"),
  operator("people projects", "set a person's project access — selected project, all projects, or no projects"),
  operator("people revoke", "end a person's access — their sessions, invites, and signed modes end with them; history stays"),
  operator("tokens create", "make one of your API tokens: --name, --access read|act, --days 30|90|365, optional --projects a,b; your password at the prompt or --password-stdin; the token is shown once"),
  operatorRead("tokens list", "your API tokens: name, access, projects, made, last used, expiry — never a secret; your password at the prompt or --password-stdin"),
  operator("tokens revoke", "end one of your API tokens now, by name or id; your password at the prompt or --password-stdin"),
  operator("tokens rotate", "replace one of your API tokens on the same terms; the old one works 10 more minutes (--overlap), then stops; the new one is shown once"),
  operatorRead("mode show", "the repository's operating mode, in full — or 'locked' when none is signed"),
  operator("mode set", "sign a per-repository operating mode (password ceremony; standard or hands-off, always expiring)"),
  operator("publish merge", "say yes to ONE waiting merge — it fires only when CI is seen green on the exact commit you authorized"),
  operator("publish refire", "recover a merge whose issued call went silent — re-enters the full merge road, never auto-retried"),
  operatorRead("review show", "whether a project's finished builds get one automatic review"),
  operator("review on", "one automatic review of each finished build whose check passes; only HIGH findings send it back, once"),
  operator("review off", "finished builds go straight to the person, unreviewed"),
  operatorRead("chat-approval show", "whether your own taps in your paired chat approve plans and merges: all projects and each project's own setting"),
  operator("chat-approval on", "let your paired chat approve plans and merges in all your projects or one (--repo); lasting, with limits; previews until --yes"),
  operator("chat-approval off", "stop approving from chat for all your projects or one (--repo); one step"),
  operator("mode revoke", "revoke a repository's mode — one click, every act it covered falls back to its own ceremony"),
  operator("config set", "set phase or spend configuration"),
  operator("config clear", "clear phase or spend configuration"),
  operatorRead("thread list", "your own interactive agent threads: each one's title, project and where it stands"),
  operatorRead("thread show", "one of your threads: its latest turn, its end and its Ship, in Toolroll's words"),
  operator("thread end", "end one of your threads for good (its agent stops; its work can still be shipped for a week)"),
  operator("thread remove", "remove one of your threads' working copy (refused while its agent may run or a Ship is open)"),
  operator("thread ship", "ship one of your threads' committed work: shows its terms, asks, then takes your password typed now"),
  operator("thread save", "save one of your threads' committed work as the branch toolroll/code-<id> in its project (no pull request, no merge); says the git merge that puts it on your branch"),
  operator("setup clear", "clear installation setup"),
  operator("verify set", "approve the one shell command the plane re-runs after every future commit (--quick \"<cmd>\" approves the fast check Quick runs); --self-heal binds one approved-setup replay when a required project executable is missing"),
  operator("verify clear", "revoke a repository's approved verification command; --level quick revokes only the quick command"),
  operator("verify level", "set a project's checks after each build: quick (the approved quick command), full, or off — an approver's act, in the ledger"),
  operator("intake grant", "grant an intake source"),
  operator("intake run", "run intake now"),
  operator("intake preview", "preview what intake would file"),
  operator("intake pr-comments", "intake review comments from a pull request"),
  operator("intake clear", "clear intake configuration"),
  operator("webhook primary", "choose which service receives alerts"),
  operator("bridge", "the Telegram bridge (pairing, tokens, the follower)"),
  operator("enroll", "grant a repository authority (backends, dispatch) — its own explicit yes"),
  operator("revoke", "take an authority grant back"),
  operator("publish", "the publication pass: push built branches, open pull requests, sweep merges"),
  operator("publish grant", "grant publication or auto-merge authority"),
  operator("publish revoke", "take a publication grant back"),
  operator("publish unblock", "lift a repair's merge hold"),
  operator("publish rearm", "re-arm a refused merge after fixing the named cause"),
  operator("serve", "the operations console (HTTP)"),
  operatorRead("serve check-public", "is this server ready on its --public-url? checks the URL, --allow-host, the console on --port, the certificate, HSTS and the proxy, and names each problem; sends no credentials"),
  operator("watch", "the unattended loop, kept running"),
  operator("up", "console + worker + browser, one command"),
  operator("onboard", "add this repository, report signed-in agents, install or --remove the operator skill (--yes), offer the starter flows (--starter <ids>), and print the handoff"),
  operator("daemon", "install the loop under the OS service manager"),
  operator("background on", "keep this computer's Toolroll running: a login item that starts `up --laptop` when you log in; hands over from the `up` this terminal runs and puts everything back if the service doesn't answer (--port)"),
  operator("background off", "stop running in the background: unloads and removes only Toolroll's own login item"),
  operatorRead("background show", "whether Toolroll runs in the background here, whether it is running now, and any other service on this database"),
  operator("stop", "stop this computer's Toolroll after its running work is saved: the background service (until the next login), or the `up` running in a terminal"),
  operator("open", "open this computer's Toolroll at a terminal, signed in: the terminal UI, or the browser with --web (starts it first when it isn't running); never prints a sign-in link"),
  { ...operatorRead("welcome", "the three steps to a first result (agent, project, first task) as the console's welcome shows them; at a terminal it walks them one at a time"), flags: [jsonFlag, dbFlag] },
  { ...operator("welcome sample", "add the sample project (a tiny repository with one function and its test) in your projects folder, as this computer's password-free owner at a terminal: the console welcome's Try a sample project; takes no folder or name"), flags: [jsonFlag, dbFlag] },
  operator("password set", "set this computer's first password, typed twice at your own terminal (never a flag, file or environment variable); every session signs in again and local mode stays on"),
  operator("password reset", "reset a forgotten password at the computer running Toolroll, typed twice at your own terminal (the one approver, or --as <name>); every session of that account ends and a saved first password that no longer works is removed. Anyone who can run commands as you on this computer can do this, as they could read the saved file"),
  { ...operatorRead("doctor", "check that Toolroll's service holds no key, token or password a build could read; names what it finds and the steps to fix it, never a value, and changes nothing"), flags: [jsonFlag] },
];

/**
 * Whether each row may run on a central server for a person signed in with their own API token (`runOperateAs` in
 * operate.ts), stated for every row by name. "no" is this machine's own infrastructure, credentials, files and the
 * commands that only make sense beside a checkout (or that the local CLI answers itself); "step-up" is approvals,
 * people and policy, which stay in the console and chat; "yes" runs as the person, within their token's scope and
 * project access. A row missing here fails the contract test, and runs nowhere remotely meanwhile.
 */
const REMOTE_NO: readonly string[] = [
  "plugin list", "plugin install", "plugin update", "plugin rollback", "plugin remove", "plugin validate",
  // A fast start is a person at this computer (fast-start.ts).
  "task new", "task keep",
  // Answered by the local CLI, or a client of a central server itself.
  "", "pulls", "graph", "repos", "repos add", "repos remove", "repos add-from-github", "contract", "skills list", "skills get", "skills install",
  "link", "unlink", "update", "release", "demo", "connect", "chat",
  // This machine's checkout, saved profile, credentials and catch-up.
  "project show", "project use", "brief", "lead token", "lead say", "grok connect", "grok disconnect", "grok status", "health",
  "assignment show", "assignment updates", "assignment claim", "assignment check", "assignment brief", "assignment inbox", "assignment ack",
  // Workers, the loop and the services that run here.
  "claim", "heartbeat", "worker release", "reap", "tick", "build", "reconcile",
  "runner register", "runner retire", "runner bind", "runner capacity", "coordinator mint", "coordinator revoke", "mcp", "outbox deliver", "peek",
  "serve", "serve check-public", "watch", "up", "onboard", "daemon", "background on", "background off", "background show", "stop", "open", "welcome", "welcome sample", "password set", "password reset", "doctor", "bridge", "setup show", "setup clear",
  // Provider keys and model tools on this machine.
  "providers", "keys status", "keys set", "keys clear", "keys verify", "keys auth", "models check", "models update", "models watch",
  // Result records read with this machine's sign-in: project access, never a token's narrower scope.
  "models results",
  // Earned rules (results routing): the project's own results, and its rules' doors, with this machine's sign-in; a
  // remote token never changes which models run (the rule door refuses it in the write too).
  "models suggestions", "models accept", "models dismiss", "models turn-off", "models keep", "models try", "models stop",
  // The code map's switch and report: this machine's sign-in, never a token's (code-map-acts.ts refuses one in
  // the write too).
  "map on", "map off", "map report",
  // Your own interactive agent threads: the console on this machine holds them; never a token's.
  "thread list", "thread show", "thread end", "thread remove", "thread ship", "thread save",
  // Publication and release.
  "publish", "publish status", "publish merge", "publish refire", "publish unblock", "publish rearm", "publish grant", "publish revoke",
  // A repository's authority grants on this machine.
  "enroll", "revoke",
  // Flow steps that fetch addresses or run checks and scripts here.
  "flows import", "flows trigger check", "flows script save",
  // Lets a flow script on this machine start Chromium in its sandbox: a person here, with their own password.
  "flows browser",
  // Reads this machine owner's own Claude and Codex session files (~/.claude, ~/.codex).
  "memory propose",
  // Declarative TUI panels live in this machine's ~/.toolroll/panels.toml.
  "card list", "card remove",
  // Markdown import reads a local file on this machine.
  "roadmap import",
];
const REMOTE_FOLLOW_THROUGH: readonly string[] = [
  // On the server's machine or in the console: each writes through a verified person, and they read saved model text.
  "task handover", "task before-after", "task failing-first", "finding list", "finding show", "finding send", "finding resend", "finding close",
  "captures list", "captures show", "captures export", "captures mark",
];
const REMOTE_STEP_UP: readonly string[] = [
  "proposals", "decide", "task regate", "task approve", "task accept", "task merge", "run settle",
  // Putting tasks away, restoring them, and moving them to the Roadmap: a person's act, in the console or on the server's machine.
  "task archive", "task restore", "task tidy", "task move-to-roadmap", "task land", "knowledge apply",
  // Changing project memory: a person's own password, never a token (the lead only proposes it in chat).
  "memory decide", "memory retire", "memory apply", "memory tidy", "memory restore", "memory unmerge", "memory on", "memory off",
  "flows card approve", "flows card send-back", "flows script approve", "flows unattended",
  "roadmap config", "roadmap split",
  "approver list", "approver add", "people list", "people invite", "people projects", "people revoke",
  // A person's own API tokens: a password step-up on the server's machine, or the console. Never with a token.
  "tokens create", "tokens list", "tokens revoke", "tokens rotate",
  "mode show", "mode set", "mode revoke", "chat-approval on", "review on", "review off", "config set", "config clear",
  "verify set", "verify clear", "verify level", "project checks", "project check-access", "project concurrency", "project fallback", "intake grant", "intake clear", "webhook primary",
];
const REMOTE_YES: readonly string[] = [
  "status", "needs", "integrations", "ready", "gaps", "grants", "sync", "audit",
  "read", "wait", "task add", "task ask", "task checks", "task ship", "task ready", "task add-tests", "task list", "task show", "check-progress", "task wait", "task complete", "task revise",
  "task state", "task block", "task unblock", "task next", "task steer", "task pause", "task continue", "task assign", "task scope", "task plan", "task hold", "task unhold", "task require",
  "task requeue", "task review", "task repair", "task route", "task reopen", "task stop", "task resume",
  "task log", "task send", "task handoff", "task attach",
  "runner list", "coordinator list", "cap list", "cap add", "outbox list", "incident list", "incident resolve",
  "config show", "verify show", "intake show", "intake run", "intake preview", "intake pr-comments", "template list", "template show",
  "webhook status", "review show", "chat-approval show", "chat-approval off",
  "canvas list", "canvas pins",
  "knowledge search", "knowledge impact", "knowledge refresh",
  "map", "map area", "map file", "map search", "map refresh",
  "memory search", "memory decisions", "memory show", "memory review", "memory status",
  "flaky list", "flaky show", "card",
  "flows list", "flows show", "flows export", "flows create", "flows edit", "flows trigger add", "flows trigger pause", "flows trigger resume",
  "flows trigger remove", "flows card add", "flows archive",
  "roadmap schema", "roadmap list", "roadmap show", "roadmap events", "roadmap wait",
  "roadmap add", "roadmap move", "roadmap label", "roadmap dep", "roadmap comment",
  "roadmap archive", "roadmap restore", "roadmap link", "roadmap promote",
  "models status", "models list",
];

/** Every row's remote policy, by invocation. Exported for the contract test, which holds it to the guide exactly. */
export const REMOTE_POLICY: ReadonlyMap<string, RemotePolicy> = new Map([
  ...REMOTE_NO.map(invocation => [invocation, "no"] as const),
  ...REMOTE_FOLLOW_THROUGH.map(invocation => [invocation, "no"] as const),
  ...REMOTE_STEP_UP.map(invocation => [invocation, "step-up"] as const),
  ...REMOTE_YES.map(invocation => [invocation, "yes"] as const),
]);
/** How many times each invocation was classified — the contract test refuses a row stated twice. */
export const REMOTE_POLICY_COUNT: number = REMOTE_NO.length + REMOTE_FOLLOW_THROUGH.length + REMOTE_STEP_UP.length + REMOTE_YES.length;

/**
 * Easy-start C3: the commands a laptop's local owner may run through the terminal UI (local-owner.ts runAsLocalOwner),
 * each with the act it is; every other row (and every command with no row) is refused to the local owner before any
 * command code runs. Credential, people, policy and infrastructure commands are never here.
 */
const LOCAL_ALLOW: Readonly<Record<string, LocalOwnerAct>> = {
  "plugin list": "read", "plugin validate": "read", "plugin install": "skill-library", "plugin update": "skill-library",
  "plugin rollback": "skill-library", "plugin remove": "skill-library",
  // Reads.
  read: "read", wait: "read",
  pulls: "read", graph: "read", repos: "read", map: "read", "map area": "read", "map file": "read", "map search": "read", status: "read", ready: "read", gaps: "read", contract: "read", "skills list": "read", "skills get": "read",
  "flaky list": "read", "flaky show": "read", card: "read", "memory review": "read", "memory status": "read", "memory decisions": "read", "memory show": "read",
  // Learning loops (D3): a lesson note or a clean-up, decided by a person at the laptop (the writers check the act).
  "memory apply": "memory-review", "memory tidy": "memory-review", "memory restore": "memory-review", "memory unmerge": "memory-review",
  "task list": "read", "task show": "read", "task state": "read", "task wait": "read", "check-progress": "read", "review show": "read", welcome: "read",
  // Acts (plan C1's list).
  "task add": "file-task",
  "task new": "build-now",
  chat: "lead-send",
  "task steer": "lead-send",
  "task approve": "approve-plan",
  decide: "answer-question",
  "task stop": "stop-run",
  "task pause": "pause-run",
  "task hold": "pause-run",
  "task resume": "resume-run",
  "task continue": "resume-run",
  "task unhold": "resume-run",
  "task complete": "complete-task",
  "task accept": "complete-task",
  // Everyday-8 #1: landing accepted work, the same authority as Accept (local-landing.ts checks this exact act).
  "task land": "land-task",
  // Local-owner slice 2: its own road (operate.ts localPlanCommand); the writer checks this exact act.
  "task plan": "request-plan",
  // Local-owner slice 3: its own road (operate.ts localRetryCommand); the writer checks this exact act.
  "task requeue": "retry-build",
  "task revise": "request-revision",
  "task archive": "archive-task",
  "task restore": "archive-task",
  "repos add": "add-project",
  // The sample project (public-release 3a): its own row and act; the read-only `welcome` above stays a read.
  "welcome sample": "add-project",
  // Results routing: lowering only (route-store.ts proveRuleDoor checks the act is exactly this one).
  "models suggestions": "read",
  "models turn-off": "routing-turn-off",
  "models dismiss": "dismiss-suggestion",
  "models stop": "trial-stop",
  "map on": "code-map-switch",
  "map off": "code-map-switch",
  // Alex, 2026-12-02: what the workbench does with no password, the shell does too. A note to a task's agent is the
  // steer's act; a handoff is the per-task model change's; the phase agents are Settings → Models' (spend stays credentialed).
  "task send": "lead-send",
  "task handoff": "change-task-agents",
  "config set": "change-models",
  "config clear": "change-models",
  // A project's fallback agents follow the same rule in Fast mode (paid fallback on still takes the password).
  "project fallback": "project-fallback",
  // Roadmap Slice 1A: reads are "read", item/board mutations are "roadmap-manage", and promotion is "file-task".
  "roadmap schema": "read",
  "roadmap list": "read",
  "roadmap show": "read",
  "roadmap events": "read",
  "roadmap wait": "read",
  "roadmap add": "roadmap-manage",
  "roadmap move": "roadmap-manage",
  "roadmap label": "roadmap-manage",
  "roadmap dep": "roadmap-manage",
  "roadmap comment": "roadmap-manage",
  "roadmap archive": "roadmap-manage",
  "roadmap restore": "roadmap-manage",
  "roadmap link": "roadmap-manage",
  "roadmap config": "roadmap-manage",
  "roadmap import": "roadmap-manage",
  "roadmap split": "roadmap-manage",
  "roadmap promote": "file-task",
};
/** Every guide row's local-owner mark, by invocation: `allow` with its act, else `deny`. Exported for the inventory test. */
export const LOCAL_POLICY: ReadonlyMap<string, { local: "allow"; act: LocalOwnerAct } | { local: "deny" }> = new Map(GUIDE_ROWS.map(row => [row.invocation,
  Object.prototype.hasOwnProperty.call(LOCAL_ALLOW, row.invocation) ? { local: "allow" as const, act: LOCAL_ALLOW[row.invocation]! } : { local: "deny" as const }]));
/** The invocations LOCAL_ALLOW names, for the inventory test (one naming no row is stale). */
export const LOCAL_ALLOWED_INVOCATIONS: readonly string[] = Object.keys(LOCAL_ALLOW);

/** Every declared command, in guide order, paired with the schema of its `--json` answer (src/contracts/cli.ts).
 * An unclassified row is "no": nothing runs remotely by omission. */
export const COMMAND_ENTRIES = commandEntries(GUIDE_ROWS.map(row => ({ ...row, remote: REMOTE_POLICY.get(row.invocation) ?? "no" })));

/** The invocations the guide states, for the contract test (a classification naming none of them is stale). */
export const GUIDE_INVOCATIONS: readonly string[] = GUIDE_ROWS.map(row => row.invocation);

/** The guide `contract --commands` dumps: each declared command's row, projected from COMMAND_ENTRIES. */
export const COMMAND_GUIDE: readonly CommandRow[] = COMMAND_ENTRIES.map(entry => entry.guide);
