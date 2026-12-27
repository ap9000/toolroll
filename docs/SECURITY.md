# Security

[Report a vulnerability privately](../SECURITY.md#reporting-a-vulnerability).

## Threat model

Toolroll runs agents as your OS user. Protect the person’s decisions, private
files, credentials, other work, saved evidence and the code that gets deployed.
A separate checkout keeps edits apart. The OS sandbox limits what code can do.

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

## What not to over-fence

- **Your own account.** A live terminal is your shell. Software you run
  outside the sandbox, including another assistant, can read your files,
  keychain and database, control your browser or use a remembered CLI login
  (`up-login.txt`) to approve as you. Sign out there or avoid saving a login.
  Terminal and agent detection prevent mistakes. They cannot establish who
  is at the keyboard.
- **Ordinary work.** Keep routine reads, drafts and inspection within existing
  project access. Use the same checks in chat, apps and CLI. Ask again when
  authority or terms require it. Never turn a link, preview or retry into consent.
- **Tools the project needs.** A check may need one sign-in, a browser or a
  local server. Use the narrowest supported grant. Keep the rest of the
  sandbox in place and disclose what else the grant exposes. If a grant
  cannot be enforced, stop. Test each guard against the real boundary.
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

The [sandbox table](guide/security.md#what-an-agent-can-reach) follows
[the implementation](../src/agent-fence.ts). On Mac, Codex and OpenRouter
use the same Seatbelt sandbox as other builds. On Linux their commands use
Codex’s sandbox. The shared runtime uses bubblewrap and seccomp on Linux,
with user namespaces, socat and ripgrep. Where it cannot run, including
Windows, affected builds stop unless an operator explicitly allows
unconfined agents (`config unconfined-agents allow`, shown as **Not confined**).
Local mode refuses unconfined work.

**Reads.** Current builds can read much of your home and other tasks’
checkouts. Project read restrictions narrow this. Deny Toolroll’s private
state, database, logins, tokens, configuration and other runs’ private files.
Both sandbox policies deny reads and writes to [known profile folders](../src/protected-storage.ts)
for Slack, Telegram, Discord, Teams, WhatsApp, 1Password, Bitwarden,
Chrome, Chromium, Brave, Edge, Arc, Firefox, Zen, Vivaldi, Opera, Orion,
Safari and Toolroll’s shared browser. This covers checks, flows, coding
sessions and tool servers too. Strip chat and vault variables
(`SLACK_`, `TELEGRAM_`, `DISCORD_`, `TEAMS_`, `OP_`, `BW_`, `BITWARDENCLI_`).
Custom browser data directories, portable apps and unlisted
stores may fall outside that list. Rules are set at launch. Shared temp
files, later paths and process environments on Mac can expose data.

**Writes.** `project writes` defaults to `workspace` even with **Full access**.
Allow the checkout, commit data, package caches, temporary and agent session
files. Keep shell startup files, login items, agent settings, Git config,
hooks and info protected. Toolroll’s Git disables hooks, file monitoring,
submodules and signing and rejects command or include directives. Project
tool servers keep their own network and cannot load build-written code.

Full access removes provider prompts. Use it only for trusted work.
`anywhere` and approvals predating write limits permit writes outside the
workspace wherever the sandbox allows. A writable parent can let a build
swap a user-owned installation and its seccomp helper. A change after
validation stops the next launch, but a fresh validation can trust the
replacement. Use a root-owned installation for these builds.

**Network.** Read the approved [network policy](../src/egress.ts). Without a
saved setting, Fast defaults to open internet and local services. Secure
defaults to the provider and detected registries. Pre-network approvals
keep the narrow default. An approver can add hosts (`project network --allow`)
or choose `open`. A later setting cannot silently expand an approval.

With a host list, the run’s proxy admits public addresses only, HTTP on 80
and HTTPS tunnels on 443. Results record allowed and refused connections.
The proxy cannot inspect encrypted content. Any permitted host can receive
what the build sends. Mac blocks direct traffic, UDP, DNS and indirect
fetches. Only the proxy and tools are reachable locally unless `--local any`
admits **every** local service. Linux isolates loopback and blocks host
D-Bus, container and display sockets. Linux Codex commands cannot use the
proxy and stay offline unless both Full access and open networking apply.

**Checks and reviews.** Setup and checks normally run fenced. In Fast mode
planning, scouting, builds and checks can use the owner’s GitHub credentials,
including push access. Reviews never get them.
[Sign-ins](../src/check-access.ts) gives checks specific Claude, Codex and
GitHub credentials within the allowed network. Grant files by exact name,
never a parent folder or symlink. Unsandboxed checks have the operator’s
access, including Toolroll itself. Only an operator may widen check access.
Dedicated reviews require an OS sandbox and a separate read-only checkout
even when unconfined agents are allowed. They get no project tools. The
[review broker](../src/review-broker.ts) limits reads and any approved
review checks. Their receipts cannot stand in for a deployment check.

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
  nonrenewable Claude access tokens from outside the sandbox.
- **Terminals.** Each sandboxed launch starts a separate session. It can
  keep a terminal supplied for it or open its own, unless device reads are
  denied. It cannot open another terminal or inject keystrokes with `TIOCSTI`.
- **Local databases.** Fast builds and checks can use System V shared memory
  and semaphores for Postgres. They can also attach to or remove another
  program’s blocks, including a lock whose removal can stop a server.
  Secure denies both.
- **Browsers.** Saved-result checks and Fast builds, including their
  sandboxed commands, may register or look up
  `org.chromium.Chromium.MachPortRendezvousServer.<pid>` for headless
  Chromium. Secure builders, their setup commands and tool servers cannot.
  A flow needs a marked script zone and a person’s approval
  (`toolroll flows browser <flow> on`).
  Changes to the flow or script cancel it. No other flow launch inherits it.
  macOS cannot bind that name to the caller’s process ID. Another launch
  could block startup or message a browser. Chromium uses the kernel’s
  sender process ID and may return an empty reply. Testing Playwright’s headless
  shell 156.0.8078.4 found no port theft or escape. Other builds may differ.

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
running candidate code. Compare both builds offline in the sandbox.
Recheck at every deployment
entry. Stop if the head moves, approval expires, is revoked or superseded,
or the approver loses access.

[Targeted reruns](TESTING.md) trust test code for coverage alone. Tests can
misreport results or change their own harness and dependencies. The check
sandbox limits writes and network but allows broad home and repository
reads. The nightly full run can catch omissions without a detection deadline.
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
in fenced `monitoring.json` (`0600`), outside the ledger. Only instance
operators may read `/metrics`.
