# Security

## You approve what runs

A task's scope (goal, boundaries, checks, the agent and model) is shown in
full and approved before anything is built, and the approval is bound to
exactly those terms. Results wait for a person to accept them. Releases pass
the project's own check command before they can be deployed.

## Toolroll on your own computer

A new install started with `toolroll` (or `toolroll up --laptop`) has one
owner and no password. The browser on this computer and the terminal screen
act as that owner. This is **local mode**.

**Who it protects you from.** Programs you run yourself, as your own user and
outside Toolroll, are you: they can already read your files and use
your browser, so Toolroll doesn't pretend to stop them. Its checks for "a
coding agent is running this" or "this is a terminal" keep you from mistakes;
they are not walls. Agents Toolroll starts are a different matter: while
local mode is on, every agent, check, setup command and flow script runs
with the guard below, whatever was saved before, and anything that would run
without it is refused.

**What the owner can do without a password:** file tasks and chat with the
lead, approve a plan, answer an agent's question, stop, pause or resume a
build, mark a result Complete, ask for a revision, archive a task, add a
project, and choose Claude Code or Codex as the default agent. A plan
approved this way is attended work only: protected (two-person) work, raised
permissions, releases and deployments, work a coordinator filed, and
projects whose checks run outside the fence all need a password. A local
approval stops counting the moment local mode is turned off.

**What always needs a password:** hands-off modes, merging and publishing,
releases, people and access, API tokens, credentials and secrets, settings
changes, browser terminals, team conversations, and letting an MCP client
sign in. Where one of these is refused, the page offers **Set a password**
(or `toolroll password set` at your terminal). Setting it signs every tab
and the terminal in again; local mode stays on, so attended work still
needs none. A forgotten password is reset the same way, at the computer
running Toolroll: `toolroll password reset` (typed twice, at a real terminal,
never under a coding agent, a remote token or `--json`). It ends that
account's sessions, remembered passwords, chat pairings, phone notifications,
lead sessions and lead tokens, and is recorded as "password reset at this
computer". API and MCP tokens and coordinator credentials stay, as on any
password change: revoke them yourself if someone else may know the old
password. The line Toolroll draws is this computer's account: anyone who
can run commands as you here can reach its database, and so reset a
password, exactly as they could read the saved first password. An instance operator can turn local mode off in **Settings →
People and sign-in**, with the password; it is never turned back on from
there.

**The browser key.** On an install that listens only on this computer, a
signed-in cookie isn't enough to change anything. When you sign in (the
link `toolroll` and `toolroll open` use, your password, or a reconnect),
Toolroll hands the browser a key, once, that only pages at
`http://127.0.0.1:<port>` can read. Every change sends it. A page on another
port, even one holding your cookie, can read but not act. Each restart of
Toolroll makes the old keys stale: an open tab then says **Toolroll
restarted — reconnect**. As the owner, run `toolroll open`; with a password,
type it to reconnect.

**What remains.**

- An agent that controls your real browser can act as you there.
- A stolen cookie can read pages and sign you out, but can't change
  anything.
- On these installs, making changes in the browser needs JavaScript.

## How Toolroll protects its files

On Mac and Linux, a guard blocks direct access to Toolroll’s database,
saved logins and service files, including from a live project terminal.
If that protection is unavailable, the launch stops. On Linux,
[check the required tools](linux.md). The guard cannot stop another
service that already has access from acting on a command it accepts.

**Windows** keeps its previous behavior. There is no Toolroll file guard.
Terminals run with your account’s access. Codex and OpenRouter builds
keep Codex’s own rules. Where supported, an operator can still allow
unconfined work outside local mode. Dedicated reviews require OS protection.

## What an agent can reach

Every launch (a build's agent, its setup and check commands, a flow's setup and
script, a project tool's server) runs with your account's access, minus
Toolroll's own files:

| | Reads | Changes |
|---|---|---|
| **Toolroll's database, backups, sign-ins, tokens and evidence** | No | No |
| **Other tasks' checkouts and chats** | No | No |
| **Profiles of Chrome, Chromium, Edge, Brave, Arc, Firefox and Safari** | No | No |
| **Its own checkout** | Yes | Yes |
| **Shell startup files, login items, `~/.local/bin`, agent settings, the project's Git settings and hooks** | Yes | No |
| **Programs Toolroll runs itself**: Homebrew, the Node running Toolroll and, on a Mac, Chrome, Brave, Chromium and Edge in Applications | Yes | No |
| **The rest of your home folder and other projects** | Yes | Yes |
| **The internet and local services** | Yes | Yes |

**Global installs don't work inside a build**, as before: `npm install -g`,
`brew install` and anything else that writes into those folders is refused.
Installing into the project works: `npm ci`, a Python virtual environment, a
Cargo build.

**Toolroll finds its own programs in a short list of folders**, whatever your
PATH says: the system's, Homebrew's and those of the Node that runs it. It runs
`git`, `gh`, `ps` and others outside the guard, with access to its database, so
a build must not be able to put its own in their place. Everything else runs
inside the guard with your whole PATH, so it finds every tool you have.

- **Agents always run inside the guard**, wherever they were installed, even
  when Toolroll only asks for a version or sign-in. A build can write what they
  load. A sign-in window prints the address to open instead of opening your
  browser.
- Claude Code from its own installer can't be updated from Settings. Run
  `claude update` in a terminal.
- `toolroll peek --tmux` uses a tmux server of its own, without your tmux
  settings, and prints how to attach to it.
- `gh`, `tmux`, `op` and `tailscale` have to come from Homebrew or your
  system's package manager. Toolroll says so when it finds one elsewhere. After
  you install Homebrew itself, restart Toolroll.
- When Toolroll reaches a remote over ssh, your ssh settings apply, but it
  doesn't share connections (`ControlMaster`) or save a new host's key. Connect
  to a new host once in a terminal.

**Browser profiles are shut** because one that is signed in to Toolroll can act
as you there. A build can still start a browser with a profile of its own.

So approve only work you would run yourself. On Mac and Linux, the older
project settings for hidden folders, workspace-only writes and allowed hosts no
longer apply. A plan approved with one of those limits asks to be approved
again. It never starts with wider access.

**Three things run alone**, with no network and nothing from your home folder
but the tools they need: the test grader, a reviewer's approved checks and the
build that proves a release. On Linux:

- They can't make or use a Unix socket at all, not even between their own
  programs. A test that needs one fails there. On a Mac they can, inside their
  own folders.
- They don't see drives under `/media` and `/mnt`, unless your PATH names a
  folder there, or a network folder that isn't mounted yet when they start.
- If someone mounts a disk elsewhere, such as under `/srv`, while one runs, it
  can reach that disk with your account's rights. It can't cause that itself.

Toolroll's own Git on a build's checkout runs hardened (no hooks, fsmonitor,
submodules or signing), reads none of your global Git config but its plain
values (identity, line endings, a standard git-lfs install), and refuses a
checkout whose config includes a file or names a command.

**Limits to know:**

- In **API-key mode** an agent's own provider key is in its environment, so its
  shell can read it. Subscription mode, the default, puts no key there.
- A project's tool secrets stay in a per-run broker. The agent gets only its
  address and a token that stops working when the run ends. On a Mac, a build
  can read a tool server's environment through the process list.
- On Linux, a build can add a startup or agent settings file that wasn't there
  when it started. Nor can Linux close a browser profile that is first made
  while a build runs.
- On Linux, a settings file in the home folder that is replaced while an agent
  works is no longer closed to that agent. The same goes for the project's
  `.git/config` when an agent works in the project's own folder. Toolroll's own
  files stay closed.

Each run records how it was guarded. For research, Canvas and browser control,
Toolroll starts Chrome separately with Chrome's sandbox enabled. See
[Security](../SECURITY.md).

### How build sessions are protected

A build runs as your own user, so Toolroll keeps the secrets it holds (tool
keys and sign-ins, the Linear key, a Google mail connection, flow webhook
secrets) away from it in layers:

- **The guard.** The operating system denies the build Toolroll's own
  folders (the table above).
- **The broker.** A run's tools are served by a broker in Toolroll's own
  process, outside the guard. The agent gets only the broker's local address
  and a key for that run, which stops working when the run ends. Another
  run's key opens nothing.
- **The keychain.** At rest, secrets are in the macOS Keychain (through
  `security`, with the value on its input) or the Linux Secret Service (the
  system's `secret-tool`, value on its input). A build can still ask
  the keychain for an item, so each is sealed with a key in `tool-secrets`
  beside Toolroll's database. Toolroll makes that folder when it starts,
  before any build, and records which key it made; a folder, key or link put
  there by anything else is refused. What a build reads is ciphertext.
  Secrets are read only when a run starts. Files from before move into the
  keychain the first time they are used, and the plaintext copy is removed.
  Where there is no keychain, or the keyring doesn't answer, secrets stay in
  owner-only files, and Settings and `toolroll integrations` say so.
- **Short-lived tokens.** A service connected by signing in gives each run
  a fresh access token of its own, made outside the guard when the run starts
  and limited to read access for research steps where the service allows.
  The refresh token never leaves Toolroll, and one renewal runs at a time
  across Toolroll's processes. If a renewed sign-in can't be saved, the run
  doesn't start and every token made for it is revoked. The run's token is
  revoked when the run ends, or runs out on its own where the service has no
  way to revoke it. Keys you paste in stay in the broker. Settings → Tools
  shows which each tool uses.

What remains: any program of yours running outside the guard (not started by
a build) can read what you can, including Toolroll's folder and the keychain.
Toolroll protects your secrets from its builds, not from other software you
run.

## Unattended permissions

**Settings → unattended permissions** chooses the starting policy for new
tasks. **Auto** lets routine repository commands and edits proceed while the
provider may stop on a risky permission request. **Full access** runs Claude
with `--dangerously-skip-permissions`, Codex (and its OpenRouter transport) with
its own sandbox off, and Gemini with `--approval-mode yolo`, so permission
prompts cannot pause work while you are away. Toolroll's guard stays on. Use Full access only for repositories and setup commands you trust.

Every new-task and task-scope form has the same two-choice control. A task's
choice is durable through planning rewrites and is sealed into the approved
execution profile; changing the installation default never broadens an
existing scope or approval.

## Sign in with your identity provider

**Settings → Sign-in** (instance operators) connects Toolroll to
your organisation's identity provider: Okta, Microsoft Entra, Google,
Auth0, Keycloak or anything else that speaks OpenID Connect.

1. In the provider, create a web app (OpenID Connect, authorization code)
   and register the redirect address the Sign-in page shows
   (`https://your-address/login/sso/callback`). Have it put the person's
   groups in the ID token (the `groups` claim, or name another).
2. On the Sign-in page, enter the provider's address (its issuer), the
   client ID and secret, and which groups may sign in: each group is an
   Operator or a Viewer, in all projects or chosen ones. A person's first
   matching group decides, and it decides again at every sign-in, so
   moving someone between groups in the provider changes their access here.
   No matching group, no entry. `*` matches everyone.
3. Choose who may still use a password: everyone, or only instance
   operators (a way in if the provider is down).

The client secret is kept in `sign-in.json` beside the database (`0600`),
never in the database. People who sign in with the provider have no
password here: an approval or any other step-up is confirmed with a
**Confirm with …** link that asks the provider to check them again. That
re-check counts for one step-up, within five minutes, and is used up by it even
when that step-up is refused — except approving a plan or sending a chat
message, which give it back when nothing happened. Signing in with the
provider never counts as one. An existing account can be
linked to the provider from the Sign-in page. Every sign-in, account made,
access change and settings change is in the action ledger.

## Your password, remembered for a while

On this computer (a direct connection to `localhost`, never through a proxy or
another address, with no forwarding headers of any kind), a password you
typed — to sign in, or for any step-up — is remembered for **15 minutes** for
two everyday acts only: approving a plan whose terms are standard permissions
with one approver (from the task page or a chat proposal), and sending a chat
message. Leave the password box empty and it's used. (Replying to an agent's
question, steering, pausing and stopping never ask for a password.) The window starts only from a password you typed (or the identity
provider checking you again), is never extended by using it, and ends at sign
out, when the session or your credentials change, or when you press
**Forget** beside "Password remembered" in the sidebar.

Everything else still asks for your password typed now: raised permissions,
protected (two-person) work, plans an agent wrote, merging, publishing,
signing a mode, credentials and secrets, people and access, project
admission, deleting, and resuming or overriding a stopped build. An approval
records how you were checked — "approved by alex (password remembered from
10:42)" — in the task and the action ledger.

The trade-off, plainly: if someone takes over your signed-in session on this
computer within those 15 minutes, they can approve standard-permission work.
Press **Forget** before you step away, or sign out.

## Sessions and API tokens

**Settings → Sessions & tokens** shows where you're signed in (the browser,
the address, when it was last active) and signs out any one of them, or
everywhere else at once. Sessions survive a restart of Toolroll;
only a hash of each session's cookie is kept. Instance operators can see and
end everyone's.

Scripts and CI use an **API token** instead of a password:
`Authorization: Bearer so_…`. A token reads, or acts as its person (files
and manages work), and never approves anything; it expires in 30, 90 or 365
days; it is shown once and only its hash is kept. Each request a token makes
is named in the action ledger. A token outlives a password change and ends
when its person is removed or their access changes.

An MCP client can **sign in** to `/mcp` instead of being given a token. It
opens Toolroll's own sign-in in your browser, then asks you to allow it: read
or act, and which of your projects, confirmed with your password. What it
gets works only at `/mcp`, lasts an hour and renews itself for 30 days at
most; after that it asks again. It is listed under **Sessions & tokens** as
"MCP: <client name>": revoke it there or with `toolroll tokens`, and its next
call is refused. A change to your projects or role ends it too. Sign-in needs
Toolroll's https address (`--public-url`), or this computer's own. Reconnect
the MCP client to renew its connection manually: `toolroll tokens rotate`
refuses these managed tokens. Their access is the intersection of your
current projects, the API token's limit, and the projects you consented to.

Before you allow or decline, sign-in errors stay on Toolroll; registering a
client doesn't make its return address trusted. Pending sign-ins are capped
at 20 per source address and 200 overall. Unused client registrations are
capped at 20 per source and 500 overall, and expire after a day. Limits refuse
new requests instead of evicting someone else's sign-in. Source addresses
come from the direct peer or the last hop appended by the local TLS proxy.

Each refresh rotates both secrets. Toolroll retains every issued refresh
hash for that connection: reuse of any older secret revokes the whole
connection, including tokens just issued by a concurrent refresh. Unknown
guesses cannot revoke it. These hashes are never included in data exports.

Coordinator credentials (`coordinator mint --days`, 90 days unless said)
and runner tokens (a year from registering; every start registers again)
expire too.

## Guessing a password gets nowhere

Five wrong passwords in a row lock that name for 15 minutes, doubling with
each further lock up to a day; the right password waits too. Every place a
password is typed counts: signing in, a request that carries one, and each
password step-up inside the console. One address trying many names runs out
of tries on its own. Locks are kept in memory, so restarting Toolroll
clears them.

## Everything is on the record

**Workflows → Audit log** keeps who did what, and when: work (runs,
decisions, approvals), console requests, account and access changes,
sign-ins (and refusals, locks and sign-outs), and policy changes with what
changed, like "Auto → Full access" for the permission default, a subagent's
tool rules, an agent choice or an operating mode. Filter it, open it as JSON,
or export it as CSV. It is append-only in the database; it doesn't copy
passwords, prompts or request bodies. A name typed at sign-in that isn't an
account is kept as "unknown account", in case it was a password in the wrong
box.

## Running it as a service

`/healthz` answers `{"status":"ok"}` (or 503) for a load balancer or
orchestrator, from any address, and says nothing else. Errors are always
logged; set `TOOLROLL_LOG_FORMAT=json` for one JSON object per line.
Key-shaped text is blanked from log lines.

## Secrets never travel

Keys and passwords are entered only on the console's secure screens, never
in chat. They live in private files (`0600`) on this computer, never in the
database, a log, a card or a message. Key-shaped text is blanked from logs,
drafts and anything a step keeps.

A service you connect with one click is signed in on its own page. Standing
Orders registers itself with that service, and the code that comes back only
works with a one-time proof it kept (PKCE). The token it gets is kept like
any key.

## Outside steps are pinned

A web request's host is fixed in the zone, and card text is encoded in its
address, so a card can't redirect it. Email goes only to checked addresses,
and a password is sent to the mail server only over TLS.

## Public addresses

Webhooks and shared forms can be public (through Tailscale Funnel or a
reverse proxy) while the console itself stays private. Each webhook has its
own secret address, and GitHub and Linear deliveries are checked with their
signatures.
