# Security

[Report a vulnerability privately](../SECURITY.md#reporting-a-vulnerability).

## Threat model

Toolroll runs agents as your OS user. Protect the person’s decisions, private
files, credentials, other work, saved evidence and the code that gets deployed.
A separate checkout keeps edits apart. A small guard protects Toolroll’s own
files. It does not confine a build to its project: a build can read and change
your other files, and use the internet, as you can.

- **Assume hostile input.** A message, web page, tool reply or repository can
  mislead an agent. A build controls its output, dependencies, scripts, symlinks,
  Git files and anything else it can write. None can grant access, choose the
  trusted repository or prove who approved an action.
- **A step made from words is a proposal.** The turn that writes it
  [never sees a request](../src/workflow-ask.ts), an app’s answer or an
  earlier step’s result. Text written for the example is only shown.
  [Where the step goes](../src/workflow-destinations.ts) must come from the
  person’s words or the workflow’s own steps, and anything Claude added to
  an address is marked. A request fills in the sender’s address, never
  another destination. In JSON written as text inside a setting, what is
  filled in is escaped, so it stays in its quotes. In a step you write
  yourself, put a fill-in in JSON inside quotes: `"{{card.title}}"`.
  Without them it isn’t escaped. Nothing runs. Keeping it stays with the person.
- **Trust the installed service, its private records and the OS.** Resolve
  paths against those records. Recheck identity, project access, action and
  exact terms at use. Check and write together. Refuse missing, changed or
  conflicting proof. Widen access only by an explicit, recorded decision.
- **Keep the console private.** It serves plain HTTP. Use localhost or a
  private network such as Tailscale. A local browser key binds changes to
  the console’s origin on loopback-only installs. A stolen cookie can still
  expose pages. See the [operator guide](guide/security.md#toolroll-on-your-own-computer).

## What not to over-restrict

- **Your own account.** A live terminal is your shell. Software you run
  outside the guard, including another assistant, can read your files,
  keychain and database, control your browser or use a remembered CLI login
  (`up-login.txt`) to approve as you. Sign out there or avoid saving a login.
  Terminal and agent detection prevent mistakes. They cannot establish who
  is at the keyboard.
- **Ordinary work.** Keep routine reads, drafts and inspection within existing
  project access. Use the same checks in chat, apps and CLI. Ask again when
  authority or terms require it. Never turn a link, preview or retry into consent.
- **Tools the project needs.** A check may need one sign-in, a browser or a
  local server. Use the narrowest supported grant. Disclose what else the
  grant exposes. If a grant cannot be enforced, stop. Test each guard against the real boundary.
  Keep bypass cases in [the attack suite](../test/attacks/).

## Who can approve

A build cannot approve itself. A person agrees to the exact action and
scope, including the execution profile. [Person proofs](../src/person-proof.ts)
include password, identity provider, passkey, eligible local or remembered
sessions and paired chat, subject to the action’s rules. A local owner can
approve eligible attended work only while local mode stands.

- Lead and remote API tokens cannot give a person’s approval, count as a
  second person, merge by hand or authorize release or deployment. Scripts,
  remote CLI and MCP can use expiring read or act tokens, optionally limited
  by project (`toolroll tokens create`). Only the hash is stored. Password
  bearers warn on every response and are refused from 0.10.0.
- [Delegation](../src/approval-authority.ts) lasts only within its terms.
  Check signed modes, flows and schedules at dispatch. In single-owner
  **Fast** mode the [lead setting](../src/lead-plan-approval.ts) defaults on.
  It covers eligible unchanged build plans within project settings. It
  excludes releases, protected work, imported requests and wider access.
  **Secure** withdraws that delegation. A lead token alone never suffices.
- Only an instance operator can change **Approval rules** (`project rules`),
  with an extra identity check and a ledger entry.
  A project can exclude the requester, including the original filer on a
  revision, the standing order’s creator or the scope author. Some CLI and
  pre-schema-102 tasks have no named filer. Rules cannot identify an unknown
  requester or retroactively withdraw approvals.
- [Protected projects or paths](../src/approval-policy.ts) require two
  different people to approve identical terms. Modes, routines and AI
  teammates cannot vote. Check declared paths at approval and the actual
  diff at completion. If one approval covered a change that turns out to
  touch protected files, someone else must complete it. Log every approval.

## What a launch can reach

On macOS and Linux, [Toolroll’s guard](../src/toolroll-guard.ts) keeps its
database, sign-ins, saved evidence and service files from agents, project
commands and live project terminals. If the guard cannot start, those launches
stop. Chrome instances that Toolroll starts for scouting, Canvas and browser
control use Chrome’s own sandbox outside the guard.

**Everything else is yours to share.** A build runs with your account’s access.
It can read and change your home folder, other projects and shared temporary
files, and reach the internet and local services. Approve only work you would
run yourself. A saved project setting for hidden folders, workspace-only writes
or a host list no longer applies on macOS or Linux. An approval that promised
such a limit is refused. It never starts with wider access.

**What still stays closed to a build:**

- Toolroll’s state folder, backups, logins, tokens and `~/.toolroll`, and other
  tasks’ checkouts and chats.
- The profiles of Chrome, Chromium, Edge, Brave, Arc, Firefox and Safari. One
  signed in to Toolroll holds the session and the browser key together.
- [What Toolroll runs itself](../src/program-folders.ts), for writing. It runs
  `git`, `gh` or `ps` outside the guard, so a planted one would reach the
  database. Its own PATH is therefore a short list, whatever yours says: the
  system’s folders, a Homebrew’s and the running Node’s. All of that Homebrew
  except `var`, all of that Node install and Xcode are held, and for a Toolroll
  running as root the system’s own folders too. Global installs into them fail
  inside a build. The list is made once, when Toolroll starts. A version manager
  installed by Homebrew is never on it: what it starts lies in your home folder.
- On a Mac, the browsers Toolroll starts, for writing: Chrome, Brave, Chromium
  and Edge in Applications.
- What those programs load: Git’s, gh’s and npm’s settings are held. npm runs
  from `/`, not from a project, and ignores the settings of a global folder you
  moved elsewhere. tmux gets a server of its own without your settings, and npm
  and cargo keep Toolroll’s downloads in its state folder.
- ssh, a push and a clone run inside the guard. Your ssh settings can include
  files and run programs from anywhere, and a project’s hooks run with a push.
- Launches keep your whole PATH, in its order. Every agent runs inside the guard
  even when Toolroll starts it for itself, wherever it was installed: a build
  can write its settings, plugins and tool servers. So do your login shell,
  capability probes and delivery command. None of them gets a Toolroll token.
  `gh`, `tmux`, `op` and `tailscale` from outside Toolroll’s list are not run.
- The guard is on from the first start. Before there is a database, it covers
  the place where the database will be, `--db` and `--state` included.
- Shell startup files, login items, agent settings and the primary checkout’s
  Git config, hooks and info, for writing. Toolroll’s Git disables hooks, file
  monitoring, submodules and signing and rejects command or include directives.
- Chat and vault variables (`SLACK_`, `TELEGRAM_`, `DISCORD_`, `TEAMS_`, `OP_`,
  `BW_`, `BITWARDENCLI_`), which never reach a launch.

**Launches that work alone.** The test grader, a reviewer’s approved checks and
release builds get no network, no socket of another program and nothing in your
home folder but the tools they run. On Linux a kernel filter refuses Unix and VM
sockets, datagram pairs and io_uring, and the view starts from an empty root:
only the top of stacked mounts comes along, and no automount. bubblewrap can't
keep out a disk that someone mounts elsewhere while the launch runs. Dedicated reviews use a separate read-only
checkout and get no project tools. The [review broker](../src/review-broker.ts)
limits what a reviewer asks for. Its receipts cannot stand in for a deployment
check.

**What the guard does not do.** It covers a process and its children. A running
Docker service, tmux server, local SSH server or another open app that accepts
commands may still act with its own access to Toolroll files. On Linux a build
can add a startup or agent settings file that did not exist when it started and
read a browser profile first made while it runs. A settings file in the home
folder that is replaced while an agent works is no longer closed to that agent,
nor is the project’s `.git/config` when an agent works in the project’s own
folder. Toolroll’s own files stay closed. A build can also change what a
startup file of yours loads from somewhere else in your home folder. A Claude
build can add a tool server to your own Claude, because Claude saves its account
in the same file. Toolroll’s own Claude runs load it only inside the guard. A build can change your other
tools, such as those in `~/.cargo/bin`, a version manager’s folder or
`~/.local/share/claude`. Later
builds then run them inside the guard, and you run them outside it.
Rules are set at launch. Process environments on Mac can be read by a build.

**Checks.** Setup and checks run under the same guard. In Fast mode planning,
scouting, builds and checks can use the owner’s GitHub credentials, including
push access. Reviews never get them. [Sign-ins](../src/check-access.ts) gives
checks specific Claude, Codex and GitHub credentials. Only an operator may
change check access.

**Windows** keeps its previous launch rules and has no Toolroll file guard.
Codex and OpenRouter builds retain the Codex profile. An operator can still
allow unconfined launches where supported. Local mode refuses them. Windows
terminals start as the signed-in user.

## Credentials and Mac exceptions

Keep secrets out of logs, URLs and the database. Use owner-only files
(`0600`). Seal tool secrets, Linear keys, mail tokens and flow webhook
secrets in the OS keychain with a key denied to builds. Show when private
files are used instead. The [tool broker](guide/security.md#how-build-sessions-are-protected)
keeps refresh tokens and gives runs short-lived access. In API-key mode
the agent’s own key is visible to its shell. Default subscription mode
supplies no provider API key.

A secret card can use 1Password on this computer. Toolroll keeps a sealed
reference by its ids and reads the value again at each use. Item names go only
to the person answering the card. Only the owner of a single-account
installation can list items or use a new one: `op` answers for the whole
computer, not for one project. A saved item stays with the person who saved it.
A newly chosen field must be one the list offers, checked again as it is read,
so notes and one-time codes are refused. An agent asking again never opens a 1Password
prompt. A service account token goes only to `op`.
The Mac and iPhone apps show the same names and send back ids. They keep names
only in memory. A paired phone needs its passkey and an open card for the list
too. Cancelling, or losing the phone, stops `op`. A service account token is
entered on the Mac.

A person can open the same card with `/secret` in a Direct Chat. Only their own
signed-in message can. Anything typed after the name is dropped. A Direct Chat
message that holds a known key shape waits, unsaved, until its sender chooses;
`sendAnyway` is good for that text, chat and request only. The check knows the
shapes in `src/secret-shapes.ts`. It isn't a guarantee.
A draft or comment that may hold a key stays on its page. Direct Chat saves
composer text only through `src/browser/kept-text.ts`.
The Mac and iPhone apps ask the same way. Once a draft has held a key, nothing
of it is written to disk until it is empty or sent, even with the key taken out.
It stays in memory when its chat closes, and goes with another account or Mac.
A message waiting on the phone is kept without its words, and says so after a
restart. A phone app that can't show the choice is refused the message, as
before.

- **Keychain.** Build agents and Claude reviewers can reach keychain services
  for sign-in. Any item open to every program may be read. Other items keep
  their app restrictions or prompts. Setup, checks, flows and tool servers
  lack that access. Toolroll can supply checks with GitHub and current,
  nonrenewable Claude access tokens from outside the guard.
- **Terminals.** Each launch starts a separate session. It can keep a terminal
  supplied for it or open its own. It cannot open another terminal or inject
  keystrokes with `TIOCSTI`.
- **Browsers.** A flow’s script zone that starts a browser waits for a person’s
  approval (`toolroll flows browser <flow> on`). Changes to the flow or script
  cancel it. The guard itself does not stop a program from starting a browser.

## Release and deployment

Deployment requires completion and the approved passing machine check for
the exact candidate. A project can enable [automatic release approval](../src/release-auto.ts).
Permission to run the check alone grants nothing else. Toolroll must verify
both required PR checks and the release check on that commit.

A person’s [release approval](../src/release-carry.ts) can cover later commits
on the same pull request only if policy permits and production output is
byte-identical. Check each commit and the full range. Only unit tests under
`src/`, the app and flows journey scripts, eligible Markdown under `docs/`,
the root README and changelog qualify. Exclude agent instructions, policy,
CI settings, harnesses, helpers and fixtures. Limits are 400 changed lines,
20 files and 800 lines of churn.

Verify authority from Toolroll’s records and hash the Git objects before
running candidate code. Compare both builds offline, without the home folder.
Recheck at every deployment
entry. Stop if the head moves, approval expires, is revoked or superseded,
or the approver loses access.

[Targeted reruns](TESTING.md) trust test code for coverage alone. Tests can
misreport results or change their own harness and dependencies. Checks run
with broad access to your files and the network. The nightly full run can catch omissions without a detection deadline.
A test cannot decide who may release or deploy.

## Audit and monitoring

A task’s **Evidence pack** (`task evidence`) records its filer, rules, terms,
approvers, agents, cost, changed files, checks, completion, publication and
sealed ledger entries. Each entry includes the previous entry’s hash.
The running console rechecks history every ten minutes. The ledger page or
`toolroll ledger verify` finds the first break on demand.

An operator can choose **Make a checkpoint** or run `ledger checkpoint`.
Copy it off the machine and compare with `ledger verify --checkpoint <it>`.
The chain has no secret key. A database writer can rewrite and reseal
history after the last external checkpoint, including local checkpoints.
Entry order cannot prove timestamps.

In **Settings → Monitoring**, an operator can send ledger events and chain
heads to a signed webhook or folder. Events include who, what, when,
project, task and brief detail. Exclude secrets, prompts and request bodies.
Traces carry timing, model, tokens and cost, never prompts, diffs or files.
Use HTTPS except on this machine. Keep signing secrets and collector headers
in guarded `monitoring.json` (`0600`), outside the ledger. Only instance
operators may read `/metrics`.
