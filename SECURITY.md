# Security

## Reporting a vulnerability

Please report security problems privately, not in a public issue: use
**Report a vulnerability** on the repository's Security tab (GitHub private
vulnerability reporting). Include what you found, how to reproduce it, and
the version or commit. You'll get an acknowledgement within a few days.

Only the latest release is supported with security fixes.

## Security model in brief

Toolroll runs AI coding agents on your own computer, as your own
user. What it promises:

- **No agent approves its own work.** Approvals need your password on a
  screen that restates the exact terms, and the agent fence keeps your
  remembered login, runner tokens and the database out of agents' reach.
  The lead's token and API tokens can't approve, merge by hand, be the second
  person on protected work, or stand behind a release or deployment; those
  need a person's proof (docs/plans/approval-policy.md). **Accepted limit:** a
  lead (or any program) running as your OS user outside Toolroll's fence, such
  as an assistant in your own terminal, can read the remembered login
  (`up-login.txt`) and approve as you, since Toolroll can't tell it from you at
  your own command line. Don't keep a remembered login on a machine where you
  run such an agent, or sign out of the CLI there.
- **Your chat apps, browsers and password managers are out of every build's
  reach** (docs/plans/chat-management.md §1.1). Every launch Toolroll fences
  (builds, checks, flows, tool servers, coding sessions), under either fence
  policy and on every sandbox, is denied the data folders of Slack, Telegram,
  Discord, Teams, WhatsApp, 1Password, Bitwarden and the Chrome, Chromium,
  Brave, Edge, Arc, Firefox, Zen, Vivaldi, Opera, Orion and Safari profiles
  (src/protected-storage.ts), whatever the project's read settings, and gets
  none of the SLACK_, TELEGRAM_, DISCORD_, TEAMS_, OP_ and BW_ variables.
  **Limits:** only the listed storage is covered: a browser started with its
  own `--user-data-dir`, a portable app or an unlisted password manager isn't.
  Build agents keep the Keychain, so the profile deny, not Chrome's cookie
  encryption, is the protection. Live terminals are your own shell and are not
  fenced.
- **One approval per release, for test fixes only** (docs/plans/release-once.md).
  A person's yes to a release's terms carries to later commits on the same pull
  request only when every change since is unit tests, the journey scripts,
  Markdown under docs/, the README or the changelog (never agent or policy
  files, agent or CI settings, the test harness, helpers or fixtures), within
  400 changed lines, 20 files and 800 lines of churn, and the production build
  is byte-for-byte the approved one. The proof reads only Toolroll's records
  and Git objects it hashes itself, runs nothing from the commit until a
  read-only preflight passed, builds in the fence with no network, and is
  checked again at every deploy entry. A moved head after the deploy started,
  an expired, revoked or superseded approval, or a lost approver stops it.
  **Accepted limit (Alex, 2026-10-25):** re-running only what failed trusts test
  code, as the full check always has. A test runs as the same user as the
  check harness in the same checkout, can misreport its own results or change
  its own harness copy and `node_modules`; the fence limits writes outside the
  run and network, but deliberately lets a run read the home folder and the
  repositories beside it. The nightly full check on main catches some
  accidental omissions, with no guaranteed time to detect them.
- **Tokens, not passwords, on requests.** Scripts, the remote CLI and MCP sign
  in with an API token (`toolroll tokens create`): it reads or acts, can be
  limited to projects, expires, and only its hash is kept. A password sent on a
  request (`Bearer name:password`) still works this release, with a deprecation
  warning on every answer, and is refused from 0.10.0.
- **The agent fence.** Toolroll's own secrets (the state folder beside
  the database, except the build's worktree, and `~/.toolroll`) are
  denied to agents by the operating system: Codex through its own sandbox on
  every platform; Claude, Gemini and ACP agents, and every command and check,
  through Anthropic's sandbox-runtime (`@anthropic-ai/sandbox-runtime` 0.0.79:
  Seatbelt on macOS, bubblewrap with its seccomp filter on Linux). Where it can't
  run (Windows, or Linux without bubblewrap, socat or ripgrep) a build doesn't
  start, unless an instance operator
  allows unconfined agents (`config unconfined-agents allow`; each such run
  says "Not confined"). The README's "What an agent can reach" has the table.
- **A build writes only its workspace.** Each scope seals where its build may
  write (`project writes`, default `workspace`): its checkout and commit data,
  the project's package caches, its temp folder and its agent's session files.
  The operator's shell profile, login items, agent settings and the
  repository's Git config, hooks and info are read-only to it, enforced by the
  same sandbox (the sandbox-runtime, Codex's profile); `anywhere` is an
  approver's explicit choice. Setup and check commands run in the build's
  fence. Toolroll's own Git on a build's checkout skips hooks, fsmonitor and
  submodules and refuses config that names a command; tool servers never run
  from what a build wrote.
- **The network a build reaches is approved with it.** Each scope seals its
  network: the agent's provider, the package registries the project uses, and
  hosts an approver added (`project network --allow`), or `open`. The
  operating system enforces it: on macOS the sandbox refuses every outbound
  connection but the run's own proxy (direct connections, UDP, name lookups,
  and asking another service to fetch, like `open https://…`); on Linux the
  build gets a network of its own, reaching the proxy by a bridge, with the
  machine's D-Bus, container and display sockets out of reach. The proxy
  admits only the approved hosts, on ports 443 and 80, to public addresses,
  and only for that run. A result shows what its proxy connected to and
  refused.
- **Separation of duties, per project** (Settings → Approval rules, or
  `project rules`). Every task records who filed it. A project can refuse
  the requester's own approval, and can mark the whole project or chosen
  paths as protected: protected work needs two different people to approve
  the same exact scope, and an operating mode, a routine or an AI teammate
  can never decide it. The requester is whoever filed the task (or the
  task it revises), made the standing order, or wrote the scope being
  approved. A task's declared paths are checked at approval, and its actual
  diff again at completion: a result that changed protected files on a
  one-person approval completes only by someone else. Only an instance
  operator changes the rules, with a step-up, and the action ledger keeps
  every change and every approval.
- **An audit trail you can check.** Every action ledger entry is sealed
  with a hash of the entry before it, and `toolroll ledger verify`
  (or the ledger page) walks the chain and names the first entry that was
  changed, removed or added. What that proves: history before a
  checkpoint you copied off the machine wasn't touched (an instance
  operator makes one with `ledger checkpoint` or **Make a checkpoint**;
  `ledger verify --checkpoint <it>` checks it), and, while the console
  runs, that a change to history it already checked is noticed within ten
  minutes (at once by `ledger verify`). Each task has an
  evidence pack (the task page's **Evidence pack**, or `task evidence`):
  who filed it, the approved terms and approvers, the rules in force, the
  agents and their cost, the changed files, the checks, completion and
  publication, and its ledger entries with their seals.
- **Monitoring sends only what it says** (Settings → Monitoring). The audit
  stream carries ledger entries (who, what, when, the project and task, a
  short detail line; never a secret, prompt or body) to the webhook or folder
  an instance operator sets, each webhook request signed. Traces carry run
  timings, model, tokens and cost, never a prompt, diff or file. The signing
  secret and a collector's header value live in `monitoring.json` (0600,
  fenced from agents), never in the database or the ledger; `/metrics` needs
  an instance operator. Addresses are https (http only to this machine).
- **Secrets stay out of the database, URLs and logs,** in 0600 files. Project
  tool secrets, the Linear key, Google mail tokens and flow webhook secrets
  rest in the OS keychain, sealed with a key the fence denies,
  and a service connected by signing in gives each run only a short-lived
  access token, never its refresh token. See the README's "How build
  sessions are protected".
- **Reviews** run with no tools in a dedicated read-only checkout, inside a mandatory OS fence (macOS sandbox or Linux bubblewrap) that never honors the unconfined-agents setting; a machine that can't provide that fence doesn't start the review.

Known limits:

- The chain has no secret key. Someone who can edit the database file can
  rewrite history after the last checkpoint kept off the machine, and the
  next pass reseals it for them; checkpoints kept in the same database
  don't stop that. Copy checkpoints off the machine (streaming them out is
  the next release). Times are as written: an entry added later with an
  earlier time isn't caught.
- Approval rules bind the people the console knows about. Tasks filed from
  the command line or before schema 102 name no filer, and turning a rule on
  doesn't withdraw approvals already given.

- Programs you run yourself, outside the fence, can read what you can:
  Toolroll's folder and your keychain included.
- In API-key mode, an agent's own provider key is in its environment.
  Subscription mode (the default) puts no key there.
- **Full access** lets an agent change files anywhere on your computer
  outside the fence. Use it only for repositories you trust.
- On a user-owned install (npm or nvm under your home), a launch that may
  write the install's parent folders could swap Toolroll's code and its
  seccomp helper alike: the fence denies writing the install and the
  helper, not renaming a folder above them. A swap after Toolroll first
  checked them refuses the next launch, but a later fresh check would take
  the new copy. Use a root-owned install for write-anywhere builds.
- The console serves plain HTTP. Keep it on localhost or a private network
  such as Tailscale; don't expose it to the internet.
- The network rule restricts where a build connects, not what it sends
  there: the proxy never decrypts TLS, so an approved host (a registry, the
  provider) receives whatever the build sends it.
- On a Mac a build reaches no local service but its own proxy and tools. A
  project that needs local test servers sets `project network --local any`,
  which admits every local service on that Mac (the macOS sandbox can't admit
  some local ports and refuse others). Linux builds always have a loopback of
  their own.
- On a Mac, a project's checks may register and look up one macOS service
  name pattern so Playwright's Chromium headless shell can start sandboxed:
  `org.chromium.Chromium.MachPortRendezvousServer.<pid>`. A build's agent
  gets the same rule in Fast mode only, to look at what it made; a build in
  Secure mode and tool servers can't. A flow's "Run a script" zone gets the same rule, and
  nothing more, only when the zone says it starts a browser and a person
  approved browser use for the flow with their own password (`toolroll flows
  browser <flow> on`; a lead's or remote run's token can't); changing the
  flow or that zone's script ends the approval, and the project's setup and
  every other flow launch never get it. The same residual applies to it. Chromium picks that name itself, and the sandbox can't
  tie the pid in it to the process asking. So a hostile check can reach
  across launches: register the name for another process's pid, so a
  default-named Chromium started outside its sandbox with that pid (your own
  Playwright or Puppeteer headless shell, another project's check browser)
  fails to start; or look up a running one's rendezvous server and send it
  messages. That server picks what it hands out by the sender's pid, as the
  kernel reports it, and may answer an unknown sender with an empty reply;
  what more it checks depends on how Chromium was built. Assessed against
  Playwright's Chromium headless shell 156.0.8078.4: no port theft or escape
  was found, but there is no guarantee beyond that, so treat it as
  cross-launch messaging and denial of service you accept by running browser
  checks sandboxed.
- On a Mac in Fast mode, a build's agent and the commands that check its work
  may use System V shared memory and semaphores, so a Postgres of their own
  can start. macOS can't limit them to blocks the build made: a hostile build
  could attach to or remove a block another of your programs made. A Postgres
  you run keeps only a small lock there, not its data, but removing it could
  stop that server. Secure mode refuses both.
- On a Mac, a build's agent can reach the keychain's services (securityd):
  Claude Code signs in from the keychain. The sandbox runtime allows that to
  every sandboxed process (anthropics/sandbox-runtime#755), so a build's
  agent can read any keychain item, the login keychain's included, whose
  access list lets any program read it; items that ask, or that name their
  programs, stay closed. Toolroll denies those services to everything else
  it sandboxes: a build's setup and check commands, a project's checks,
  flows and tool servers, a check a project gave **sign-ins** included:
  Toolroll itself reads Claude Code's and gh's sign-ins from the keychain,
  outside the sandbox, and hands just those tokens to the check in its
  environment (Claude's current access token, which the check can't renew).
- Every sandboxed launch on a Mac can open terminals of its own and no
  other, can't type into a terminal (TIOCSTI), and starts in a session of
  its own, so it has no terminal of whoever started Toolroll. A program
  started on a terminal made for it (a live terminal, a coding session)
  keeps that one. A project that denies `/dev` or its terminal devices by
  name in its read-deny list gets no terminal of its own either.
- Codex's command sandbox can't use a proxy: its commands are offline unless
  the project's network is `open` and the build has Full access.
- A project's tool servers keep their own network reach (they hold the
  tool's secrets, not the agent's code).
- Approvals sealed before network rules run with the narrow default: the
  provider and the project's registries, no local services.
