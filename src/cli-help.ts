/**
 * The top-level usage text, on its own so `toolroll --help` can print it
 * without loading every command family (see cli-fast.ts).
 */

import { DEFAULT_MAX_DEPTH } from "./scan.js";

export const HELP = `Toolroll: local-first workbench for coding agents.
  toolroll                               open the terminal workbench (--web: browser)
  toolroll demo                          try sample tasks with no model calls or cost
  toolroll repos add <folder>            connect a local repository
  toolroll connect <url> --browser       sign in to a Toolroll server
  toolroll task add "<change>" --repo .  queue a task from the shell
  toolroll task show <id>                state, diff summary, checks, and next step
  toolroll task log <id> [-f]            tail a task's live output (--sub: subagents)
  toolroll task handoff <id> --to <ag>   hand a task's worktree to another coding agent
  toolroll update                        update to the latest release
Workbench keys: n new task · a accept · r send back · A agents · H handoff · g goto · ? all keys
More: toolroll <command> --help (read, wait, task, repos, host, config, models, view, card, handoff) · toolroll internals`;

export const HOST_HELP = `toolroll host: manage remote computers over SSH

  toolroll host pair <user@host> --label <name> --host-key <SHA256:fingerprint> [--port <port>] [--project <id>]
  toolroll host list
  toolroll host status [hostId]
  toolroll host revoke <hostId>

Verify the fingerprint on the other computer before pairing. Repeat --project
for each allowed project. Without it, only status checks are allowed.
Status checks the remote Toolroll service at 127.0.0.1:47123 over SSH.
Add --json to any command for machine-readable output.`;

export const READ_HELP = `toolroll read <kind>:<id> [--json]
  task:<id>             title, goal, progress and checks
  run:<number>          outcome, checks and saved conclusion
  thread:<key>          recent messages, oldest first. Use --cursor for earlier messages.
  page:<slug>           title and text. Use --repo <path> to choose a project.

Chat keys include lead:12, team:<id>, direct:<id>, task:<id> and project:<path>.
You can also use separate words, as in toolroll read task labels.`;

export const WAIT_HELP = `toolroll wait --for <kind>:<id>:<state> [--timeout <seconds>] [--json]
  task:<id>             queued, running, needs-person, ready, complete, done, failed, cancelled
  run:<number>          running, finished, built, no-change, parked, failed, refused, interrupted
  thread:<key>          idle, queued, running, answered, failed, stopped
  release:<task-id>     running, waiting, deployed, merged, published, done, failed

toolroll wait --for task:labels:ready --timeout 60
toolroll wait thread lead:12 --for answered

Task done includes ready and complete. Run finished includes all outcomes.
Thread idle means no reply is in progress. With no timeout, wait until interrupted or settled.
Use --timeout 0 to check once. Exit 0 on a match, 1 on a missing item or different final
outcome, 2 on timeout or invalid input, 3 on refused access. See reason in --json.`;

/** Dedicated per-noun help for `toolroll repos --help`. */
export const REPOS_HELP = `toolroll repos: manage connected local repositories

  toolroll repos                              list connected repositories
  toolroll repos add <folder> [--remote <url>]
                                              connect a local git repository
  toolroll repos remove <folder>              disconnect a repository (tasks and results stay)
  toolroll repos add-from-github <owner/name> --root <dir> [--yes]
                                              preview, then clone and connect a GitHub repo

Options
  --json      emit a machine-readable JSON envelope
  --token <t> pass a lead token when adding from an agent
  -h, --help  show this`;

/** Dedicated per-noun help for `toolroll flows --help`. */
export const FLOWS_HELP = `toolroll flows: inspect and manage automated workflows

  toolroll flows list [--repo <path>]         list saved flows
  toolroll flows show <id>                    show stages, triggers, scripts, and active cards
  toolroll flows create --repo <path> ...     preview or create a flow (--yes to apply)
  toolroll flows edit <id> ...                preview or edit a flow (--yes to apply)
  toolroll flows trigger add|pause|resume|remove ...
                                              manage a flow's triggers
  toolroll flows script save|approve ...      manage flow script zones
  toolroll flows card add|move|approve|send-back|cancel ...
                                              manage cards moving through a flow
  toolroll flows archive <id>                 archive a flow

Options
  --json      emit a machine-readable JSON envelope
  --yes       apply a previewed change
  -h, --help  show this`;

/** Dedicated per-noun help for `toolroll view --help`. */
export const VIEW_HELP = `toolroll view: customize the terminal workbench look

  toolroll view                               show current theme, density, and saved themes
  toolroll view theme set <name>              switch to a built-in or saved theme
  toolroll view reset                         restore defaults (keeps tui.toml.bak)

Built-in themes: terminal, light, dark, high-contrast
Options: -h, --help`;

/** Dedicated per-noun help for `toolroll lead --help`. */
export const LEAD_HELP = `toolroll lead: configure and speak as the Lead coordinator

  toolroll lead token [--revoke]              mint or revoke your Lead agent credential
  toolroll lead say "<text>" [--task <id>]    post one short Lead update to chat
  toolroll lead pins                          list your pinned Leads
  toolroll lead pin|unpin <id> --key <key>    change one pin
  toolroll lead reorder-pins <old,order> <new,order> --key <key>
  toolroll lead cache [--days <n>]            show 7-day prompt-cache hit rate and cold later steps

In the console, manage leads in Agents → Leads and open shared threads in Chat.
The Lead coordinator can run on any ready provider (Claude, Codex, Gemini, Grok,
OpenRouter, or Anthropic) via Settings -> Lead or POST /engine/lead/provider.

Options
  --json      emit a machine-readable JSON envelope
  -h, --help  show this`;

/** Dedicated per-noun help for `toolroll grok --help`. */
export const GROK_HELP = `toolroll grok: manage the scoped Grok Bot credential

  toolroll grok connect                       prove your password and mint a scoped Grok Bot credential (saved 0600, never printed)
  toolroll grok status                        show connection state, principal, last use, and scope
  toolroll grok disconnect                    revoke Grok Bot's credential immediately and remove its file

Use \`--as grok\` or \`TOOLROLL_AS=grok\` with allowed commands:
  Read:  status, needs, brief, task list/show/review, roadmap schema/list/show, spend, release status, grok status
  File:  task add (queued, unapproved), roadmap add (Inbox only, agent provenance & quotas)
  Steer: task steer, task send-back / revise (attributed "Grok Bot via <person>")

Never allowed: approve, accept, close findings, release, settings/sandbox/network, terminals, spend, secrets.

Options
  --as <you> --token <t>  person proof for connect / disconnect
  --json                  emit a machine-readable JSON envelope
  -h, --help              show this`;

/** Dedicated per-noun help for `toolroll card --help`. */
export const CARD_HELP = `toolroll card: read live workspace data cards and declarative TUI panels

Built-in workspace cards
  toolroll card <source> [--repo <path>] [--days <n>] [--limit <n>] [--json]

Declarative TUI panels (~/.toolroll/panels.toml, read-only)
  toolroll card list [--json]                  list registered panels and live card previews
  toolroll card --list [--json]                same as \`toolroll card list\`
  toolroll card <path.json> [--id <slug>] [--title "<title>"] [--json]
                                               validate JSON, preview card, and register panel
  toolroll card remove <id> [--json]           remove a panel by id (or --remove <id>)

Built-in sources
  tasks, results, flows, spend, projects, builders, mode,
  integrations, providers, findings, handover

Options
  --id <slug>      panel id ([a-z0-9_-]{1,48}) when registering a panel
  --title "<text>" display title when registering a panel
  --list           list registered declarative panels
  --remove <id>    remove a registered panel by id
  --json           emit a machine-readable JSON envelope
  -h, --help       show this`;

/** Dedicated per-noun help for `toolroll handoff --help`. */
export const HANDOFF_HELP = `toolroll handoff: pull/push remote worktrees or hand off tasks between agents

Remote worktree sync (central <-> local)
  toolroll handoff pull <task> [--repo <dir>] [--profile <name>]
                                              open a central task in an isolated local worktree
  toolroll handoff push [<task>] [--note "<summary>"] [--profile <name>]
                                              upload your local diff back as a revision candidate
  toolroll handoff rebase [<task>] [--push]   rebase your handoff worktree onto central head
  toolroll handoff status [<task>]            show local diff and central check/PR state
  toolroll handoff clean [<task>] [--force]   remove an isolated local handoff worktree

Agent-to-agent task handoff (local worktree preserved)
  toolroll task handoff <id> --to <agent> [--model <m>] [--note "<text>"] [--json]
                                              transfer a task's live worktree to another agent

Options: -h, --help`;

/** The scan's own usage: \`toolroll scan --help\`. Bare \`toolroll\` outside a repository, and \`toolroll <path...>\`, scan too. */
export const SCAN_HELP = `toolroll scan [path...] — report what is in flight below a folder

  toolroll scan [path...]   report what is in flight (also bare \`toolroll\` outside a repository)
  toolroll [path...]        the same report for the paths given

With nothing connected it reports everything it can find below the working
directory. Once you connect repositories it reports those instead.

Options
  --all         report everything discoverable, ignoring connected repos
  --depth <n>   directory levels to descend (default: ${DEFAULT_MAX_DEPTH})
  --hidden      include dot-directories, which are skipped by default
  --dirty       also read each working tree for uncommitted files
  --local       branches only: no network, no pull requests, no issues
  --json        emit a machine-readable envelope instead of a report
  -o <file>     also write that envelope to a file (requires --json)
  -h, --help    show this

Nothing is written, installed, or configured. Every repository is read
through git with --no-optional-locks, so a scan never contends for the
index lock with an editor you have open.

--dirty is off by default because reading a working tree is unbounded
work: on a large or cloud-synced repo \`git status\` can take minutes,
where listing branches takes milliseconds.`;

/** The commands people rarely type: the builder's own loop, the machine contract and recovery. They all keep working;
 * `toolroll internals` (or `toolroll internals --help`) lists them so top-level help stays about the work. */
export const INTERNALS_HELP = `toolroll internals — every other command (each keeps working as before)

Starting and running
  toolroll up               app + builder for every saved project, for a server or a phone (--laptop: what bare \`toolroll\` runs)
  toolroll open [--web]     open this computer's Toolroll again, signed in (bare \`toolroll\` does the same)
  toolroll welcome          the three steps to a first result (--json: the model)
  toolroll welcome sample   add the sample project to your projects folder (at your own terminal)
  toolroll onboard          make your agent Toolroll's lead: add this repo, install its skill (--yes), offer starter flows (--starter)
  toolroll background on|off|show
                               keep this computer's Toolroll running when you log in
  toolroll stop             stop this computer's Toolroll once its running work is saved
  toolroll password set     add a password (typed twice, at your terminal)
  toolroll password reset   forgot your password? reset it here (typed twice, at this computer's terminal;
                               --as <name> when several people sign in). Every session of that account ends.
                               Anyone who can run commands as you on this computer can do this, as they
                               could read the saved first password: that is the line Toolroll draws.
  toolroll link             put \`toolroll\` on your PATH
  toolroll unlink           take it off again
                               (link shows what it would do and changes nothing; add --yes to apply it,
                               or --to <dir> to choose where. It never uses sudo, never leaves your
                               home directory, and never touches a file it did not create.)

Reports
  toolroll scan [path...]   report what is in flight (\`toolroll scan --help\`: its options)
  toolroll status           running, queued, ready results, release check and plan windows
  toolroll needs            one line per item waiting on you, with its console link (--json)
  toolroll brief --since 24h
                               morning summary of finished, failed, needs-you, and spend (--json)
  toolroll pulls            report what is waiting on a person
  toolroll graph            report which work graph is already here
  toolroll integrations     which integrations work, and what to do about the ones that don't (--json)

Workbench look
  toolroll view             the terminal workbench's theme and saved themes
  toolroll view theme set <name>
                               switch the workbench's theme (built in, or one your lead saved)
  toolroll view reset       put the workbench's settings back to the defaults (keeps tui.toml.bak)

Projects
  toolroll repos            list connected repositories, and how to adjust
  toolroll repos remove <path>
                               take it out of the console; its tasks and results stay
  toolroll repos add-from-github <owner/name> --root <dir>
                               preview, then clone and connect (--yes)

Chat and the lead (\`toolroll lead --help\`, \`toolroll flows --help\`: every command of each)
  toolroll connect <url> --browser
                               sign in to a Toolroll server and save the connection
  toolroll chat --as <you> --token <t>
                               talk to your lead: one conversation across every
                               project; it proposes, you confirm (--say "…" for one turn)
  toolroll lead token       mint your lead agent's sign-in: its own work pings nobody
  toolroll grok connect     connect Grok Bot with a scoped, revocable 0600 credential (\`toolroll grok --help\`)
  toolroll lead say "<text>"  (the lead) one short message in its person's chat
  toolroll card <source>    the data chat shows as a card: tasks, results, flows, spend,
                               projects, builders, mode, integrations, providers, findings, handover
  toolroll flows list | show <id> | create | edit | trigger | script | card | archive
                               set up and inspect flows (writes preview until --yes)

People
  toolroll approver add <name>
                               add a person who can approve work

Tasks (\`toolroll task --help\` lists every task command)
  toolroll task approve <id>
                               the yes — nothing builds without one
  toolroll task accept <id> --finish
                               accept the result you read (--despite "<why>": accept it with a reason, without finishing)
  toolroll task land <id>   put accepted work on your branch as one commit (no pull requests)
  toolroll task send-back <id> --feedback "<what to change>"
                               send the result back for changes
  toolroll task retry <id>  build it again
  toolroll task ready <id>  can I merge it? each check, and what clears a blocker
  toolroll read <kind>:<id> [--json]
  toolroll wait --for <kind>:<id>:<state> [--timeout <seconds>]
  toolroll task wait <id> [--timeout <seconds>]
                               wait for this attempt to finish or need a person
  toolroll task scope <id> --goal <text> --acceptance "<statement>|<evidence,kinds>"
                               write a task's plan from the command line

Agent guides
  toolroll skills install --claude-code [--dir <path>]
                               install this binary's guides for Claude Code (preview first)
  toolroll skills install   teach a repo's agents this queue exists (preview first)
  toolroll skills list      the guides this exact binary serves
  toolroll skills get <name>  print one guide (version-matched, never stale)
  toolroll contract         the machine contract: envelope version + capabilities
                               (--commands dumps the declared command guide)

Releasing Toolroll
  toolroll release <branch> release Toolroll itself: checks, your approval, deploy, merge, tag, publish
                               (rerun the same command to continue; --help)
  toolroll release approve  a person's approval for a release
  toolroll release --recover-deploy [--stage <dir>] [--yes]
  toolroll release --release-gate <id> [--yes]
                               the release tool's recovery steps (toolroll release <branch> runs them for you)

Machine
  toolroll health           recent server latency, write waits and live streams
  toolroll ready            what could be started right now
  toolroll check-progress <run>  current or final approved check progress
  toolroll claim <id> --runner <name>
  toolroll heartbeat <lease> / worker release <lease> / reap
  toolroll tick --runner <name> --token <t> --repo <path>
                               one unattended pass over the ready set
  toolroll serve --repo <path>  run only the console
                               (--editor vscode with --runner: file links
                               open in VS Code on the device you browse from)
  toolroll watch / daemon install   run only the builder
  toolroll doctor           check no key is readable by builds, and each agent's install, PATH and sign-in
  toolroll reconcile        recover what the last stretch left behind`;

/** Dedicated per-noun help for `toolroll config --help`. */
/** Dedicated per-noun help for `toolroll config --help`, derived from the one provider list `config set` accepts. */
export function configHelp(providers: readonly string[]): string {
  return `toolroll config: which agent and model plan, build and review

  toolroll config show [--repo <path>]        which agent and model each role uses
  toolroll config set <phase> --provider <p> [--model <m>] [--repo <path>] [--reroute]
                                              choose the planner, builder, repairer or reviewer
                                              (phase: plan | build | repair | review; --repo: one project)
  toolroll config set <phase> --tier strong --provider <p> --model <m>
                                              the agent large or risky tasks use
  toolroll config set build --tier light --provider <p> --model <m>
                                              the agent small tasks build on, with no plan
  toolroll config set <plan|build> [--tier light|strong] --also --provider <p> --model <m>
                                              a second agent for the same size of task;
                                              each task runs on the one with more room
  toolroll config clear <phase> [--tier light|strong] [--also] [--repo <path>]
                                              go back to the default
  toolroll config set chat --provider <p> [--model <m>]
                                              the agent the lead and chat run on
  toolroll config set task-sizing on|off      size each new task with a quick model call
  toolroll config set flexible on|off         interactive agent threads (beta)
  toolroll config unconfined-agents [allow|refuse]
                                              whether builds run where this computer can't confine them

Providers: ${providers.join(", ")}. Settings -> Models in the browser
changes the same choices.

Options
  --reroute   re-route waiting tasks onto the updated models (automatic in Fast mode)
  --as <you> --token <t>  who is changing it, and their password
  --json      emit a machine-readable JSON envelope
  -h, --help  show this`;
}

/** Dedicated per-noun help for `toolroll models --help`. */
export const MODELS_HELP = `toolroll models: the models each agent can run, and the agent CLIs

  toolroll models                             installed CLI versions, updates and new models
  toolroll models list --provider <p>         models a provider can run, newest first, with prices
  toolroll models check                       fetch the model lists and check CLI versions now
  toolroll models update claude|codex|gemini  update one CLI while no work is running
  toolroll models watch on|off                the check every 6 hours, and its messages
  toolroll models watch <tool> [off|remind]    read or set Claude or Codex update reminders
  toolroll models watch <tool> auto-when-idle <version> <sha256>
                                               approve one staged native Mac update after 24 hours
  toolroll models results [--repo <path>]     which model built each finished task
  toolroll models suggestions [--repo <path>] cheaper models a project's results suggest
  toolroll models accept|dismiss|try <id> --repo <path>
                                              act on a suggestion
  toolroll models turn-off|keep <rule>        turn an earned rule off, or keep a paused one
  toolroll models stop <trial>                stop a trial

To choose which model plans, builds and reviews: \`toolroll config --help\`.

Options
  --json      emit a machine-readable JSON envelope
  -h, --help  show this`;
