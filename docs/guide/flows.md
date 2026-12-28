# Flows

A flow is your process drawn as zones on a canvas. Each card is one piece of
work moving through them. Open **Flows**, then **Edit flow** to draw.

## What a zone can do

| Zone | What happens |
|---|---|
| Holding | Cards wait until someone moves them. |
| Build | An agent does the work as an ordinary task, with its approvals and checks. |
| Research | An agent investigates and writes a report; no code changes. |
| Person decides | Someone approves, or sends the card back with a note. The steps after it use the result they approved; if that changes, the card comes back and asks again. |
| Run a script | One of the project's scripts (Python, Node or shell) runs with the card, with no AI. What it prints is passed on, and it can pick where the card goes. See [Code in flows](code.md). |
| Pull request | Opens a pull request for the card's built result (Projects → Pull requests must be on) and waits for CI. Green moves the card on; red takes the failure path with the failing check named, back to the build as a revision. Its **When checks pass** setting can merge (squash by default), only after a Person decides zone approved the card. |
| Sort | Jev picks where the card goes, in under a second. |
| Draft | Claude writes a reply, summary or note from the card. |
| Web request | Calls an API with the card's details. |
| Send email | Emails from your own address. |
| Use a tool | Calls one of the project's tools (MCP servers). |
| Update where it came from | Comments on (and can close) the GitHub or Linear issue the card came from, or answers in the chat thread it came from. |
| Message | Posts to the project's chat. |
| Wait | Waits for a reply to the card's email, for a set time, or until set hours (like 22:00–06:00). |
| Done | The end. |

Each zone has a **Then** (where cards go next) and, where it can fail, an
**If it fails** path. A Sort zone has one arrow per answer instead, plus
**If it isn't sure**. See [Steps that reach outside](steps-outside.md) for
Sort, Draft, Web request, Send email and Use a tool.

## Waiting for replies and time limits

Put a **Wait** zone after a Send email zone to wait for the person to answer.
When they reply, the card moves on (**When they reply**), with their reply in
its discussion and in `{{stage.<wait zone>}}` for the zones after it. If no
reply comes within the time you set (up to 30 days), the card takes **If no
reply**: a follow-up email, say, or a person's decision. A follow-up stays in
the same email thread. A Wait zone can also just wait a set time, then move
on.

Only a reply from someone the card emailed counts, and out-of-office answers
never do. Replies are read from the inbox in Settings → Email, about once a
minute, while any card is waiting on one. An email inbox trigger on the same
mailbox hands replies to their card instead of starting a new one. A reply
that arrives when the card isn't waiting still joins its discussion, and its
owner hears about it.

Any other zone can have a **Time limit**: after that long, whoever the card
waits on is reminded once (the decider for a Person decides zone; otherwise
the card's owner, or the flow's). A Holding or Person decides zone can also
move the card on then, for example to a decision anyone can make.

Each waiting card shows when its wait or time limit runs out, in your own
time.

## Fill-ins

Text in a zone can use: `{{card.title}}`, `{{card.description}}`,
`{{card.email}}` (the first email address the card mentions), `{{note}}` (the
latest send-back note), and `{{stage.<zone id>}}` (what an earlier zone said:
a report, a draft, a sort, an API's answer). A research zone also fills
`{{stage.<zone id>.items}}` (what it found: a numbered list of titles, why
each matters and its URL) and `{{stage.<zone id>.report}}` (the full report,
up to 20,000 characters).

## Editing as blocks

**Edit flow** opens on **Blocks**: what starts the workflow, then each step as one sentence, joined by what it
hands on. Press a word to change it there, or a block for all its settings. Drag a block, or press Alt with the
arrow keys, to move it. **Drawing** shows the same steps on the canvas; both edit the same draft.

A blank, a step that nothing leads to or a loop without an end is said on its block, and again before you save.
Deleting a step says what else changes: where “If sent back” now leads, or another workflow that waits for it.
If someone else saved meanwhile, their changes and yours are both kept, and nothing is saved until you look it over.

## Saying a step

Type the next step under a workflow’s blocks, or dictate it on Mac and iPhone. Claude
writes the block from your words and the workflow’s own steps, never from a request.
Toolroll then fills it in from the newest request, so you can keep it or change it.

Each try is one Claude turn, or two when the block writes with AI: the second writes
the text for the example. **Spend** counts both, stopped and failed ones too.

## What starts cards

**Triggers** add cards on their own: a button (which can also be shared as a
public form), a schedule, GitHub (new issues, a label, new pull requests,
failed checks), Linear, another flow's cards reaching a zone, a webhook, an
**email inbox**, a **chat channel**, or a **plane review**.

**Repeating work** is a scheduled flow: a Build task step and a schedule
whose **standing order** holds the task to file each time — goal, what to
leave alone, allowed paths, requirements, success checks, a per-run budget
and an optional rolling 7-day cost ceiling. It runs one at a time and skips
while the last task is unfinished. Each task waits for approval under the
project's rules like any other. The nightly-deps, test-coverage and
docs-drift templates, and recipes with a schedule, make one with its schedule
paused: nothing repeats until you turn it on (**Resume** on the canvas, or
`toolroll flows trigger resume <flow> <trigger>`). `toolroll flows show`
prints a standing order's terms.

A **plane review** reads Toolroll's own last 24 hours every day at a set time
(07:30 in your time zone unless you choose another) and makes one card per
problem worth fixing: failed or no-change runs grouped by cause (provider
error, sign-in expiry, check failure, timeout, quitting without a handoff,
a stuck lease, a process left behind), tasks that waited on a person for over
a day, sign-in and plan-limit pauses, chat replies that weren't delivered,
Broken integrations, failed release checks, and work the worker logged as
broke. Each card has the counts, run ids and short excerpts, with anything
that looks like a key hidden. The same problem on a later day joins its card
as a note while the card is open; a clean day adds nothing. It reads the
store directly, never through a script, and only projects the flow's owner
can see.

An email inbox trigger turns each new message in your mailbox into a card:
the subject is its title, and the sender and the new part of the message
(without quoted history or signature) are its details. You can limit it to
some senders or domains, or to subjects with a word in them. It reads the
account set up in Settings → Email, only reads (nothing is marked or moved),
and starts from the moment it's added. Out-of-office replies, bounces and
your own messages never become cards.

A **chat channel** in Slack, Discord, Teams or a Telegram group feeds a flow
once you connect it from the channel itself: where Toolroll is, send
`flow 12` (the flow's number, from its address). Each new message there
becomes a card, the bot says so in the message's thread, and replies in that
thread join the card's discussion. `flow off` stops it. In Teams, mention
Toolroll in each message; in a Telegram group, turn the bot's privacy
mode off in BotFather so it sees every message, not just commands.

### Runs on its own

Work a schedule's cards file waits in Needs you for approval, like any other
task. A flow's owner can let its schedule run on its own instead: **Run on its
own** at the top of the flow, or `toolroll flows unattended <flow> on --days N`
(optionally `--budget <dollars>` per attempt and `--runs <n>` a day). It takes
the owner's password, lasts 1 to 7 days, and every term is shown before you
sign. It names the schedules it covers: plain schedules are covered; a
schedule that runs a script or a plane review brings in outside content, so
it's covered only when you tick it (or pass `--include <trigger ids>`). While
it's on, the build and research tasks that cards from those schedules file
when they fire on time are approved as you, with safe permissions and the
flow's fixed acceptance criteria; a plan approves itself only when it keeps
the filed request exactly. Run now, cards made before you signed, cards a
person moved or sent back, questions, plan changes, Person decides zones,
pull request merges, publish or deploy scripts, messages, cards people add
and other triggers still wait for a person. Protected projects and projects
with protected paths can't turn it on. Adding, pausing, resuming or removing
a schedule, editing the flow, changing its owner, the owner losing access to
the project, or protecting the project ends it, and work it approved that
hasn't started goes back to Needs you. A covered script is signed by its code,
the secret names its schedule gives it, and the project file it runs (for a
Node file, every project file it imports, unless the import is computed while
it runs). Saving or removing it ends the grant, and when a project file it
runs or imports has changed or can't be read, the next card it makes ends it
too. Each run is checked as it starts and finishes: a card from a run that
didn't use the signed code waits for you. Signing again
replaces the grant the same way. The flow page shows **Runs on its own until
<date>** with **Revoke** (one click, any approver; or `toolroll flows
unattended <flow> off`), and `toolroll flows show` says the same.

### Scripts that start a browser

A "Run a script" zone that starts a browser waits until you allow it. To let one start Playwright's Chromium (end to
end tests, say), mark the zone `"browser": true` in its steps (`toolroll
flows edit`), then approve it with your own password: `toolroll flows browser
<flow> on` shows what it allows and an approval digest covering the flow and
its scripts, and `--yes --digest <digest>` approves exactly that. The script
must be written on the zone (one that runs a project file can't be approved). Until it's approved, a card
there waits with a line saying so, and nothing runs. Changing the flow or any of
its browser zones' scripts ends the approval, even back to how it was. A lead's or remote run's token can mark a zone but can't approve it.
`toolroll flows browser <flow> off` revokes it (any approver).

On the flow page, the editor's **Starts a browser** box on a script zone marks
it, and each browser zone says where it stands: **Browser: not allowed — runs
will wait**, **Browser: allowed by <name>, <date>**, or **Browser approval
ended: the script changed**. **Allow browser** (on the zone, or on a card that
waits for it) shows the same terms and digest as the CLI's preview and asks for
your password; a flow or script changed while you read is refused. **Turn off**
is one click. In chat the lead can propose allowing it (`allow_browser`) with
every term on the card, but only you allow it, with your password on the secure
review screen; `toolroll flows show` says the same status.

### Webhooks through a reverse proxy

Flow triggers can take webhooks from GitHub, Linear or any service at a
secret address under `/hooks/`. Keep the console itself private (on your
tailnet or localhost) and expose only that path. With Caddy:

```caddy
hooks.example.com {
	handle /hooks/* {
		reverse_proxy 127.0.0.1:4180 {
			header_up Host {upstream_hostport}
		}
	}
	respond 404
}
```

Then save `https://hooks.example.com` as the public webhook address on a
flow's Triggers panel. GitHub deliveries are proved with the secret the
panel shows once; Linear deliveries with Linear's own signing secret, pasted
on the panel behind your password. Addresses are never stored readable: a
lost one is replaced with **New address**, which retires the old.

## People

Every flow has an **owner**: whoever made it, until changed in **Edit flow**.
A Person decides zone can ask the owner, a named person, or anyone who
approves. The decision reaches them in their chat app with the draft in front
of them. Cards have owners, followers and a discussion with @mentions.

The canvas is live: when a card moves, or someone comments or decides,
everyone with the flow open sees it at once. Faces at the top show who else
is here, and a face on a card shows who has that card open.

## Templates

Coding, Issues to PRs (GitHub issues labelled `toolroll` → build → you
approve → pull request → a comment that closes the issue), Research, Issue triage, Spam filter, Lead routing, Effort routing,
Exception routing, Email replies, Reply and follow up (a nudge in the same
thread after 3 days without an answer), Decisions that don't stall (a
reminder, then anyone can decide), and Blank.

## Options

A workflow can have up to eight options: a switch, or a choice of a few values. Each one adds a fixed line to the
instructions of the steps it names, and those lines, with every value it can take, are part of what you approve. So
flipping one on iPhone saves at once and changes the next run, not one already going. The workflow's page lists them
under **Options**. An option can't change a script, a project, a secret or who approves.

On iPhone you can also ask for a change in your own words at the bottom of a workflow's page, like "let me choose if it
updates the docs too". You see what would change first. Apply opens the same review as any other change, and an option
that is only switched is saved at once. What touches a saved script, another project or a secret waits in the Lead chat
on your Mac until you review it there.

**Weekly upkeep** comes with four, all off. Security audit, CLI versions and Swift packages do their work even when every
package is current. If you go back to a Toolroll from before options, saving a workflow there drops its options, and
Weekly upkeep then runs **Do the extras** each week: pause it, or remove that step.

## Sharing a workflow as a file

A workflow travels as one readable JSON file, `*.toolroll-flow.json`
(schema via `npx tsx scripts/flow-file-schema.ts --stdout`): its zones in the lead's step words
(titles, kinds, `next`/`ifFails`, instructions), its triggers' settings and
the scripts it runs.

- **Export:** the **⋯** menu on a flow → **Export as a file**, or
  `toolroll flows export <id> [--out file]`.
- In **Workflows**, open **More** (⋯) → **Import a workflow file**. Choose a file
  or paste a gist or GitHub file address. From the terminal, run
  `toolroll flows import <file|https address> --repo <path> [--param name=value …] [--yes]`.
  Addresses are fetched over HTTPS from GitHub only, up to 256 KB.

A file never carries secrets or their values, webhook addresses or hashes,
tokens, people's names, chat channel connections or cards. The GitHub
repository, labels, branch, a Linear team, who decides and written-out email
addresses become parameters the import asks for. A trigger from another flow
or a chat channel stays behind (export says so).

Every import is previewed in plain words first. Its instructions came from
someone else, so read what each step is asked. Its triggers arrive switched
off until you turn them on; its scripts can't run until you **Approve** them
on the Scripts panel (or `toolroll flows script approve --repo <path> --name <script>`).
A webhook trigger gets its own new address when you make one on its Triggers
panel.

## Starter flows

Settings → Flows (and `toolroll onboard`) offers four flows that are on from
day one, each switched on with one yes: **Fix failing CI** (a failed check on
the main branch files a fix task), **Issues become tasks** (an issue labelled
`toolroll` becomes a task), **Overnight queue** (cards added in the day
start after 22:00; results wait for you in the morning) and **Morning plane
review** (`toolroll onboard --starter plane-review`: a plane review each
morning, then research that finds the root cause, a build of the fix under
your usual approvals, and a pull request; anything that fails waits in
**Needs a look**). In Toolroll's own repository the fixes land in Toolroll;
anywhere else the research says what to change in Toolroll's settings, and
the build changes nothing unless the cause is in your project. Each says what it
will do and what it never does; none merges without a person. A task's
**Do this every time…** and the lead in chat offer the matching one.

## Flows that test Toolroll

Toolroll's own repository has two scripts for flows that test it on a
schedule. Save each as a project script that runs its file, then draw:

1. A **Schedule** trigger: `daily 02:00` for the journeys, `monday 07:00`
   for upkeep.
2. A **Run a script** zone that runs in a copy of the card's work (main,
   after the project's setup). **If it fails** goes to step 3; **Then** goes
   to Done. For the journeys, add the answers **pass** (to Done) and
   **fail** (to step 3).
3. A **Research** zone that reports what failed and what to do about it.
4. A **Build** zone that fixes it, then a **Pull request** zone.

- **Real-model journeys** (`scripts/flows/real-model-journeys.mjs`) builds
  Toolroll and runs every journey of `scripts/flows-e2e.mjs` and
  `scripts/app-e2e.mjs` with real models, group by group. The release check
  scripts the model for most journeys and runs the real-model ones only when
  model-facing code changed; this is where every journey meets the real
  models. A failed journey runs once more, with the journeys it needs, to rule
  out a flaky model. It prints each journey that failed twice, its error and
  what it saw, the real model turns it took, and ends with `goto: pass` or
  `goto: fail`. It stops itself at 120 minutes; give the script 130. On a busy
  computer a suite waits for memory or a free Claude slot before it starts
  (`TOOLROLL_CHECK_PROVIDERS` caps real model turns at once, 4 by default),
  and the wait moves its 120 minutes on by as much (allow for that in the
  script's limit).
- **Weekly upkeep** (`scripts/flows/weekly-upkeep.mjs`) runs `npm outdated`
  and `npm audit`, and compares the installed claude, codex and gemini with
  the versions it recorded last time (in
  `~/.cache/toolroll-flows/weekly-upkeep.json`). It prints one line per
  thing to act on and fails when there is one.

Both run inside the agents' fence with the computer's claude and codex
sign-ins, the npm registry and servers on localhost. The fence keeps
Toolroll's saved keys out of reach, so the journey that needs an OpenRouter
key is skipped there, and says so.

## Insights

**Insights** on a flow shows where cards fail or get sent back, how long they
wait, how each script does, how well Sort zones sort (how often people moved
a sorted card elsewhere, by how sure Jev was), which problems a plane review
keeps finding (on how many days), and every step's run log.

## From chat

The lead draws, edits and runs flows from plain words: "add a step that
emails the customer once I approve", "move the Stripe card to billing". Each
change is a card you confirm.
