# Changelog

Each release opens with one line on its theme, then **New**, **Changed**, **Fixed** and **Action needed** (only
the ones it has). New items start with a bold title of two to six words. Each item takes at most two lines and says
where to find it. Notes for maintainers (CI, release tooling) go on the GitHub release. Entries before 0.9.104 use
the older format.

## 0.9.274 — 2027-01-02

Clearer iPhone For you swipes and cards, paired-iPhone release deploy checks, plus the all-in-one Mac download and speed updates from 0.9.273.

### Changed
- iPhone and iPad For you cards now commit full drags after a pause and fast flicks, show recommendation, impact,
  and alternative count inline, and use clear action labels instead of generic Open or Other.

### Fixed
- Paired iPhone release approvals now run the release deploy check in its own sandbox and record the paired-iPhone
  login-only approval method in the run's launch note.

### Action needed
- **Switching from the Homebrew formula?** Let work finish, run `toolroll background off` if you enabled the login item, quit the app, then run `toolroll stop`.
  Run `brew uninstall --formula --ignore-dependencies ap9000/toolroll/toolroll` before you [install or upgrade the cask](docs/guide/mac-release.md#switch-from-the-old-homebrew-formula).

## 0.9.273 — 2027-01-02

All-in-one Mac download and faster native Mac, iPhone, and backend responsiveness.

Toolroll for Mac now includes everything you need to run locally.

### New
- **All-in-one Mac download.** Drag Toolroll from the DMG to Applications. To use it in Terminal, choose **Toolroll → Install “toolroll” CLI…**.

### Changed
- Mac chats isolate streaming updates from the sidebar, open diffs lazily in the active mode, cut active task reads,
  and show optimistic sends and Lead pins.
- iPhone and iPad prioritize interactive taps ahead of background prefetches, check socket health immediately on
  resume, and batch live task and streaming Markdown updates.
- Server idle scans use indexed ledger queries, move Lead summaries off the HTTP loop, pin shadow WAL backups, and
  return conditional 304 responses for unchanged reads.

### Fixed
- Idle bundled Mac daemons now refresh cleanly after app updates across foreground, launchd, and passwordless
  first-run installs.

### Action needed
- **Switching from the Homebrew formula?** Let work finish, run `toolroll background off` if you enabled the login item, quit the app, then run `toolroll stop`.
  Run `brew uninstall --formula --ignore-dependencies ap9000/toolroll/toolroll` before you [install or upgrade the cask](docs/guide/mac-release.md#switch-from-the-old-homebrew-formula).

## 0.9.272 — 2027-01-01

Native Domain Leads on Mac and iPhone, faster 1–2 tap iOS reviews, clearer Mac approvals, and faster Apple launches and scrolling.

### New
- **Native Domain Leads.** List, pin, create, and message scoped Domain Leads directly in Lead chat on Mac and iPhone
  without opening a browser.
- **Multi-request advice review.** Step through every pending advice request in Advice requests from For you or Lead
  chat on Mac and iPhone.
- **Outdated CLI guidance.** See when an installed coding CLI has a newer release directly inside the Mac model picker.

### Changed
- Review diffs faster on iPhone with wrapped lines, a single gutter, saved per-line drafts, and a 1-tap Live output
  button on running tasks.
- Switch Macs from the iPhone For you bar, paste a pairing code directly on welcome, and jump between For you, Lead,
  and Threads at the top of the iPad sidebar.
- Mac composers use a single contextual Mic or Send control, show exact network host changes before approval, and
  display truthful check statuses across Mac and iPhone.

### Fixed
- Restored the paired Mac when iOS first makes protected data available, eliminated Mac direct-chat polling storms,
  and moved iOS cold-launch restore, draft saves, diff layout, and Mac attachment prep off the main thread.

## 0.9.271 — 2027-01-01

Lead can save research, ask another Lead for advice and follow up on changes to your work.

### New
- **Private Pages and history.** Save research from Lead without connecting a project. Open Library to revisit a Page
  or recover an earlier draft.
- **Second opinions.** Ask Lead for advice from another conversation. Review and send the request in
  Advice requests on Mac or iPhone, or in browser Chat.
- **Pinned Leads.** Pin a conversation and return to it from your Mac or iPhone.
- **Private GitHub repositories.** Create a private repository from Projects on Mac. Review the account and name
  before confirming.

### Changed
- Paired iPhones use passkeys at sign-in. You still review and confirm actions that require approval.
- Ask Lead to follow up when a GitHub pull request or Linear issue changes.

### Fixed
- Updating an account password keeps private Pages available. Mac terminals keep the selected project on refresh.

## 0.9.270 — 2027-01-01

Curated mobile themes, Iris Violet attention styling, inline question answers, richer iPhone threads and terminals, and Mac shortcut tooltips.

### New
- **Curated themes and Iris Violet.** Choose Catppuccin, Tokyo Night, Rose Pine, or Flexoki from Settings → Appearance,
  with Iris Violet replacing amber for Needs you across iPhone, Mac, web, and the TUI.
- **Inline questions and Question Dock.** Answer open questions directly inside Needs you cards or from the collapsible
  tray above the Lead composer on iPhone without leaving the thread.
- **Subagents inspector and terminal bar.** Inspect running subagents from Threads and use the Copy, Paste, modifier,
  and snippet bar above the keyboard in the iPhone terminal.
- **Mac shortcut hover tooltips.** Hover toolbar buttons on Mac to see their live keyboard shortcuts (`⌘B`, `⌘J`, `⌥⌘D`,
  `⇧⌘B`, `⌘I`, `⌘K`), updated automatically if customized.

### Changed
- **Single-row For you header.** Compacted the iPhone For you bar to project scope, Needs you / All, and More (holding
  Activity and Pages), and moved Task detail recommendations right above the decision buttons.
- **Themed iPhone Threads and loading.** Threads now adopt the active theme surface with shimmer loading skeletons,
  richer media and diff cards, and trailing card-footer Undo controls on Lead pages.

## 0.9.268 — 2026-12-31

Pair Macs to move Direct Chats safely, polish inline decisions and composers on Mac and iPhone, and fix mobile crashes.

### New
- **Pair Macs and move chats.** Connect a second Mac from Settings or the sidebar to move Direct Chats between Macs,
  with a file review sheet before any arrived build or script files can run.
- **Rich inline decision cards.** Multi-choice decisions in Lead and Direct Chat now highlight the recommended option
  with clear tap targets, inline artifact previews, and tighter secret passing.

### Changed
- **Lead composer and model pickers.** The Mac Lead composer moves the project switcher into compact pills above the
  box, and the Mac and iPhone model pickers tighten spacing and truncation.
- **Separate agent checks and sign-in.** Settings and Agents now distinguish signing into an agent from running its
  project verification check, with cleaner defaults for chat and tasks.

### Fixed
- **iPhone task detail crashes.** Fixed a SwiftUI stack overflow in TaskDetailView and an AsyncRenderer isolation crash
  affecting the iOS companion app.
- **Menu bar Lead scrolling.** Expanding Needs you or Lead chat in the Mac menu bar panel now resizes cleanly inside
  screen bounds and scrolls smoothly across long lists.
- **Concurrent secret reads.** Reading a secrets file while another save replaces it now retries cleanly instead of
  failing mid-read.

## 0.9.267 — 2026-12-31

Full native theming, multi-agent swarm rosters, clearer review decisions, and smoother local agent setup on Mac and iPhone.

### New
- **Multi-role swarm rosters.** Pick different models and roles for a swarm right from the composer on Mac and iPhone,
  and click into live subagent threads with elapsed timers.
- **Slash commands and file icons.** Type `/` in the composer for quick actions, and see language icons beside referenced
  files across chat and task views.
- **Decision recommendations and unblock actions.** Blocked and ready tasks surface a recommended next step with an
  in-place action and a follow-up composer.

### Changed
- **Full workspace theming.** Studio themes and custom accents apply across For you, cards, pickers, sheets, and status
  indicators with a quieter status palette.
- **Cleaner Mac and iPhone controls.** Terminals open straight into a shell, compact crew headers save space, and
  bottom popovers open cleanly above the dock.
- **In-app agent setup.** Direct Chat and Settings pick up local Claude, Codex, Antigravity, Cursor, and OpenCode
  models automatically and guide missing setup through Settings instead of raw commands.

### Fixed
- **Antigravity and OpenCode checks.** Effort-suffixed Gemini models map to their base model and thought level during
  checks, and Keychain sign-in works without manual storage overrides.
- **Faster saves without lock contention.** Process liveness checks now run outside database write transactions so
  background saves never block other work.

## 0.9.266 — 2026-12-30

Every task opens as a chat, the Lead looks after tasks within the plan you approved, and saving is faster.

### New
- **Lead in the menu bar.** On Mac, press Option–Period to talk to the Lead. Change the shortcut in Keyboard settings.
- **A task is a chat.** On Mac and iPhone, read the whole conversation, decide in place and message the agent while
  it works.
- **The Lead gets agents unstuck.** It tells an agent what to do under the plan you approved and shows you why.
  Approvals and new decisions stay yours.
- **Fewer repeat questions.** The Lead can answer an agent from your approved plan, project instructions or an earlier
  decision. See the source, and choose Change to give your own answer.
- **Message everyone.** While a crew works, your message in Lead goes to the Lead and that job's agents. Tap an agent in
  the header to write to it alone.
- **See what the Lead passed on.** A card under its reply shows which agent it told or asked, the exact words and
  whether they were read.
- **The Lead runs crew chat.** It can turn a job's chat on or off and choose the agents, with an undo. Your own choice
  for a job wins.
- **Decide with a swipe.** For you on iPhone shows decisions as cards you can swipe, with Undo. Release work and
  commands still need a button.

### Changed
- **Choose models faster.** The Lead's model list is short, with each agent's logo and its own effort control, on
  iPhone and Mac.
- **A crew in the header.** The agents' logos sit on top of each other beside the title. Tap them to see who is doing
  what, stop one or see the cost.
- **More room to read.** Live work and the model share one line above the message box. Live work starts closed and
  stays the way you leave it.
- **Agent logos in your lists.** On iPhone, threads and tasks show the agent's logo, then the project and what's
  happening in words.
- **Notes show who they're from.** An agent sees whether a note is yours, the Lead's or another program's. Text a script
  uploads with an API token no longer reads as yours.
- **Standing directions stay with their project.** A program can suggest one, but it stays off until you turn it on.
- **Review lessons stay with their owner.** They respect a dismissal and ask again when evidence from outside changes.
- **Release work asks first.** On iPhone, a message or change in crew chat that reaches release work needs your passkey.
  Stopping an agent never does.

### Fixed
- **Faster saves.** Toolroll asks Git and checks what still runs before it saves, so other work isn't held up.
- **One margin on every page.** Text, cards, the live panel and the buttons at the bottom line up on iPhone and Mac.
- **A tidy message box on Mac.** Its buttons line up with the text, and "Edit" on a workflow card reaches the edge.
- **Threads on iPhone.** Search tasks and direct chats together, filter by project and see what needs you first.
- **Alerts open their question.** If someone already answered, you see that above the current one.
- **Reconnecting keeps you signed in.** After a Toolroll restart, one sign-in takes you back to the page you were on.
- **A workflow you're filling in survives a restart.** Reconnect in a new tab and send what you already wrote.

## 0.9.265 — 2026-12-29

A new For you on iPhone and Mac, workflows the Lead drafts for you, and a shared chat for agents on the same job.

### New

- **For you on iPhone and Mac.** Answer questions, approve or edit plans and steer agents in place.
  See risks and changed terms before approving. Ask the Lead, start a task or run a workflow from the same box.
- **Drafted workflows.** For a big job, the Lead can draft the steps, agents and limits. Nothing starts until you
  approve the draft on iPhone, Mac or the web. Only you can approve it or raise its limits.
- **Choose how a job runs.** Hold Send on iPhone, or use the arrow beside it on Mac, for a drafted workflow, crew chat
  or both. Otherwise the Lead chooses. Set a project's default in Settings, under Lead.
- **Workflow steps in Lead.** Follow the timeline on iPhone or open the graph on Mac to see progress, costs and
  step controls.
- **Crew chat.** Agents on one job can share a chat you can read and reply to in Lead. Accept the Lead's offer, or
  choose Turn on crew chat from the Lead conversation's menu on iPhone or Mac. Turn it off at any time.
- **Pinned Leads.** Use `toolroll lead pin` to keep a Lead in your account's ordered list across devices.
- **Workflows from the CLI.** Add `--planning` and `--communication` to `toolroll task add`, `task new` or `chat`.

### Changed

- **Outside work asks first.** Tasks from GitHub, Linear or webhooks, and what follows them, ask before starting. So do
  revisions for failed CI, and work that uses an email reply or script output or that an agent wrote.
- **Workflows you didn't write.** One an agent wrote or changed, or you imported, asks before each task, even if you
  signed it. So does a card or schedule an agent adds. Workflows you wrote and signed keep running.
- **Words the Lead proposes.** Confirming a proposal for a card is your decision, but work made from its words asks you
  first. A task you move to Roadmap keeps who wrote it.
- **Workflow spending.** Agents that support dollar limits share a workflow's remaining budget. The approval names the
  agents that can't enforce one. A run with an unknown cost counts at its limit.
- **Landing in Secure mode.** Since 0.9.264, landing into your project folder from iPhone asks for your passkey each
  time. So does undoing or recovering it.

### Fixed

- **Room to write on iPhone.** In For you, your words get a line of their own. The model is a logo beside Send.
- **A crash on iPhone.** Fixed the app closing by itself on iOS 27 while it laid out its main frame.
- **Opening a notification on iPhone.** Tapping one opens its task. The app could close by itself right after.
- **Asking for a workflow change on iPhone.** The box is back for workflows whose steps the phone can’t show.
- **Project pages on iPhone.** The app no longer closes when a project's pages can't be refreshed, such as while your
  Mac is out of reach.
- **Saves no longer wait for Git.** Applying a Lead card and saving a review free the database at once, so other work
  isn't held up.
- **Choosing a project's Lead on iPhone.** Lead Model and Projects stays open when you pick a project, so you can choose
  its model.
- **Unlock lasts on iPhone.** Starting an agent chat or changing a model no longer ends your unlocked session early.
- **Selecting threads on iPhone.** Touching and holding a row in For you or Threads selects it again.
- **Releasing a hold on iPhone.** The task now says when its hold is released.
- **Copied and scheduled workflows.** They ask for approval when they should.
- **Crew messages stay put.** On iPhone and Mac, a crew message no longer disappears when the chat message before it
  joins a reply or waits in the queue.
- **Crew chat on a remote Mac.** A remote connection follows crew messages instead of showing Offline.
- **Undo after switching accounts.** On Mac, Edit > Undo no longer brings back another account’s words.
- **Move to Roadmap from Lead.** Confirming the Lead’s card moves the task. It used to say “This action is incomplete.”
- **Work sent to the Lead.** On Mac and iPhone, the box clears after sending, so the same work isn’t sent twice.
- **What a task needs comes first.** On iPhone and Mac, why it is blocked, its question or its result now show above the
  project's pages.
- **Plans that change while you look.** On iPhone, For you reads the new terms before you can approve.
- **Passkey prompt.** On iPhone, VoiceOver says which choice is on in Approvals and safety.
- **Workflows with several results.** On iPhone, the steps load once and stay. On Mac, Merge goes once it’s done.
- **Requests at the top of For you.** On Mac, open a waiting release, a setup step or a blocked project from its card.
- **Steering a direct chat from For you.** On Mac, Stop and Send now say what happened and keep your note if it
  didn't go.

## 0.9.264 — 2026-12-29

A faster iPhone app, fewer taps to finish work, and task and sign-in fixes you can do from the phone.

### New

- **Lead model and effort.** Pick either in the Lead composer on iPhone or Mac. Changes apply to the next reply.
- **Start a workflow.** Choose a workflow directly in New task on Mac or iPhone.
- **Land from iPhone.** Review and land a result in a clean project folder. If interrupted, finish the update, restore
  the branch or clear the notice.
- **Review on iPhone.** Read long changes and view restricted workflow steps over your paired connection.
- **Earlier messages and checks.** Load older Lead messages and check output on iPhone.
- **Mac terminal settings.** Choose fonts, themes and Option key behavior in Settings → Terminal.
  Preview changes before importing a Ghostty configuration under Advanced.
- **Resizable terminal panes.** Drag a divider to resize panes or double-click it to balance them.
- **New task workflows.** In Settings → General on iPhone and Mac, choose which workflows to offer and which comes
  first for all projects or one project.
- **Needs you checks.** The demo walk flags requests that stay open after you act on iPhone, Mac or the web.
- **Interactive app files.** The Lead can save and revise self-contained Canvas apps, including ones that generate HTML.
  Current viewers show a plain message without running the app.
- **Result evidence.** Result and decision reads now include check outcomes, screenshots and a short diff.
- **Session details.** The engine API now reports timing, usage and access for runs and direct chats.
  Remote requests omit folders and process details.
- **Session info on Mac.** Press ⌥⌘I in a run or direct chat to see elapsed time, model, usage and access.
- **Agent coverage.** See [Agent use cases](docs/USE_CASES.md) for tested features and known gaps by agent.
- **Sign in agents from your iPhone.** Sign Claude or Codex in again from Settings → Agents & Models, with your passkey.
  The login stays on your Mac.
- **Choose Lead effort.** In Settings, choose how long the Lead works on a reply for all projects or one project.
  GPT-6.3 Astra offers Persistent when Codex lists it.
- **Follow helpers in Live output.** On iPhone and Mac, open the shelf above the text box to see each helper’s steps.
  Background helpers now show when they finish, fail or stop.
- **Archive several threads.** On iPhone, hold a row in For you or Threads, select more, then tap Archive.
  The old hold menu moved to More when one row is selected. Find archived chats in Threads → More → Show archived.
- **Live work in chat.** On iPhone and Mac, expand the shelf above your message to follow tasks and direct chats,
  see how long the current step has been running or open a thread that needs you.
- **Show agents' commands.** Turn on commands and output for new runs in Settings on iPhone, Mac or web.
  Sharing hides past and future commands unless the project allows them. Commands and output can include secrets.

### Changed

- **Faster iPhone app.** Scrolling For you no longer pauses while agents work, and lists keep their place as rows load.
- **Faster Mac app.** Only the Mac on screen loads at launch, and chat replies no longer wait for the model picker.
- **Shared findings on iPhone.** See teammates’ findings in a task result without being asked to decide them.
- **Needs you in Lead chat.** On iPhone and Mac, tap a task card to answer a question, review a plan or open a result.
- **Review plans on iPhone and Mac.** See warnings, steps and checks before approving.
  Changes need a new approval. If the saved plan can’t be verified, request a new one.
- **Review files on iPhone.** Read long live diffs, reveal hidden lines and quote a selection in a message.
- **Pages and pictures on iPhone.** Filter recent pages by project or status and retry an image when only its preview
  loads.
- **Review changes on Mac.** Compare edits side by side, search the diff and send feedback on the result you reviewed.
- **Mac project settings.** Switch projects without losing unfinished edits. Review changed settings before saving.
- **Mac decisions.** Use the keyboard or trackpad to browse cards. Unsent feedback stays with its decision.
- **Send back feedback.** On iPhone and Mac, see the character limit before sending. On iPhone, edit line comments
  from the summary.
- **Automatic reviews.** Ask the Lead to change the reviewer before review is queued. If a change is too large to
  review, the result explains how to split it.
- **One passkey per session.** On iPhone, unlock changes, merging and landing for up to an hour.
  Releases and secrets still ask. Stop never does. End a session in Settings → Phone on your Mac.
- **Answer from your iPhone.** Reply to a running agent or release a hold with your passkey.
  If the question closes first, copy your saved answer or send it back with the result.
- **Waiting has its own group.** Threads and the Mac sidebar no longer count tasks that are only waiting as Running.
- **Terminals on iPhone.** Paired operator phones can watch by default. Saved choices still apply.
  In Settings → Terminals, turn access off or use a passkey to allow typing.
- **Simpler Mac settings.** Find Touch ID approvals and the background service in Settings → General.
  Project settings now hide unsupported network controls and no longer change agent defaults for all projects.
- **Build rules on iPhone.** In Settings → Projects → Build rules, review a rule and turn it on with your passkey.

### Fixed

- **No mid-scroll pause on For you.** Scrolling For you on iPhone no longer freezes while loading upcoming rows.
- **Your ignored files stay.** Landing a result never replaces a file Git ignores in your project folder. It names the
  file that's in the way instead.
- **Conflicts with newer Git.** A merge or rebase conflict no longer ends with "git left state Toolroll can't keep" on
  recent versions of Git.
- **Slow agent starts.** An agent that takes a while to start on a busy computer is no longer stopped as silent.
- **Sign-in checks on a busy computer.** Checking Claude or Codex starts about six times faster, so a slow moment no
  longer leaves your first task without a model.
- **Live work on task pages.** On iPhone, the panel starts closed when a task needs you, so it no longer covers the
  page.
- **iPad inbox.** Choosing Open inbox in All Macs reveals Needs you even when the sidebar is hidden.
- **Older Macs.** Lead cards keep their review instructions. Browser sharing and Roadmap explain why an update is
  needed.
- **Switch Macs safely.** On iPhone, a workflow approval or error from the previous Mac stays off the new one.
- **Open cards on iPhone.** Tap a Lead card to open its task, result, workflow or settings right on your phone.
- **Test a connected tool at any time.** Test no longer says it didn't run when its sign-in renews at that moment.
- **Finish requests where you read them.** Release holds, edit requests, rebuild and close findings on any device.
  Resolved requests and workflow decisions clear across devices.
- **Open alerts directly.** Alert taps wait for iPhone or Mac to unlock and connect. On the web, sign in
  to continue to the alert’s destination.
- **Alert taps expire.** On iPhone and Mac, only the latest tap waits, for up to 30 seconds. Going elsewhere cancels it.
- **New replies stay visible.** Opening a chat from a Mac alert no longer replaces a newer reply with an older one.
- **Running stays Running.** A review finding that needs you no longer hides a running build. It asks after.
- **The right words on iPhone.** Decisions other than a plan say what they are, such as Open finding, not Approve plan.
- **Builds without screenshots.** On Windows and other systems where Toolroll cannot safely read screenshots,
  prepared builds still run their checks. The result explains how to include the missing images.
- **Build updates in Lead.** After a retry, Lead gets one update for the saved result.
  A stopped build no longer reports success.
- **Task recovery.** Older apps keep their usual controls. Only instance operators can remove a dependency.
  Builder choices now check the whole plan, and you can retry a failed stop check.
- **Sign-in alerts.** When an agent signs back in, the alert clears for everyone who received it.
- **Unblock a task.** On iPhone and Mac, choose a project or builder, remove a failed dependency, check that a build
  stopped or resume tasks after signing in. On Mac, reply to a running agent and retry after a launch or storage
  issue.
- **Clearer results on iPhone.** Compare both sides of a finding and retry a blocked review after choosing a second
  model.
- **Faster screenshot previews.** Results load two pictures at a time and resume interrupted transfers.
  Open the full screenshot even when the preview fails.
- **Fast approvals on Mac.** The Lead’s review link opens Settings → Approvals.
- **Retry with a note.** On iPhone, retry the attempt you reviewed. If it changes, your note stays in the editor.
- **Paused runs on Mac.** Unfinished steps stay open while the run is paused.
- **Terminal access on iPhone.** Chat explains when you can watch a terminal and where to allow typing.
- **Follow checks and reviews.** On iPhone and Mac, open Live output to see which files are under review.
  The task page shows check results separately and only offers controls that work.
- **Typed keys on Mac.** A failed refresh no longer closes a direct chat and clears a key you're entering.
- **Lead chat on Mac.** Opening a sheet just after sending a message could freeze the window.
- **Following replies.** On Mac, resizing the window keeps the newest reply in view. On iOS 17, so does cancelling a
  drag at the end of a chat.
- **Paused tasks.** They keep their label on the web and no longer count as live.
- **Badly written answers.** A question, a stop or a review an agent words badly still reaches you.
- **Stopped reviews.** Stopping a review stops it: nothing it found is added, and nothing is sent back.
- **Kept results.** A repair that stops because of a problem on the computer keeps the result it already had.
- **Screenshots as proof.** They count only when the build's own agent took them for that result.
- **Large reviews read more reliably.** Each part gets its own reading allowance. Toolroll marks parts that run out as
  unreviewed.
- **Finished builds stay saved.** A mistake in an optional handoff detail no longer restarts the build.
  Replies without a finding number appear in the run notes and leave the finding open.
- **Tool sign-ins.** Checks renew expired sign-ins. If refused, sign in again in Settings → Integrations.
- **Tool diagnostics.** Toolroll’s own tool failures now appear in agent settings and stay out of Needs you.
- **Crew updates stay in order.** Reading one on any device marks it read on the others. Earlier messages load once,
  and a question stays with its answer.
- **Fewer interruptions in Lead chat.** Lead keeps task links usable, saves longer Pages, tries a slow project folder
  again and carries on after a bad tool call.
- **Claude can plan tasks again.** Read-only tasks on Mac use the current sign-in. If setup fails, another task
  can check the sign-in right away. Setup errors show the last error instead of an npm warning.
- **Agent sign-in and tools.** Tasks resume after sign-in. Gemini chats pick up project tools after the agent check.
  With live commands on, Gemini and Pi show command output in the task log.
- **Move or remove a waiting message at any moment.** While the Lead answered, a message you had queued was briefly
  taken, so Earlier or Remove could fail, or the reply could miss it.
- **A busy moment no longer sets a task back.** A start that met a busy database said its agent ran and lost its work,
  then waited to try again. When no agent ran, it now starts over at once.

## 0.9.263 — 2026-12-28

Smooth scrolling on iPhone while agents work, clearer live progress, and a Lead that recovers from tool errors.

### New

- **Agent coverage.** See [Agent use cases](docs/USE_CASES.md) for tested features and known gaps by agent.
- **Choose Lead effort.** In Settings, choose how long the Lead works on a reply for all projects or one project.
  GPT-6.3 Astra offers Persistent when Codex lists it.

### Fixed

- **Smoother iPhone scrolling.** Progress can wait while you scroll. Replies, decisions and failures appear right away.
  Task results open at the top, and reopened tasks show saved content right away.
- **iPhone tab bar.** A task left open in Threads no longer hides it on the other tabs.
- **Task names on the live shelf.** On iPhone and Mac, one running task shows its name, with its project and step.
- **The live shelf follows your theme.** On iPhone and Mac, it now matches the message box below it.
- **One row per task in Lead chat.** On iPhone, a reply about one task no longer lists it twice.
- **Tool sign-ins.** Checks renew expired sign-ins. If refused, sign in again in Settings → Integrations.
- **Tool diagnostics.** Toolroll’s own tool failures now appear in agent settings and stay out of Needs you.
- **Crew updates stay in order.** Reading one on any device marks it read on the others. Earlier messages load once,
  and a question stays with its answer.
- **Fewer interruptions in Lead chat.** Lead keeps task links usable, saves longer Pages, tries a slow project folder
  again and carries on after a bad tool call.
- **Claude can plan tasks again.** Read-only tasks on Mac use the current sign-in. If setup fails, another task
  can check the sign-in right away. Setup errors show the last error instead of an npm warning.

## 0.9.262 — 2026-12-28

Watch terminals from your iPhone without setting anything up, follow live work above the message box, and archive
several threads at once.

### New

- **Archive several threads.** On iPhone, hold a row in For you or Threads, select more, then tap Archive.
  The old hold menu moved to More when one row is selected. Find archived chats in Threads → More → Show archived.
- **Live work in chat.** On iPhone and Mac, expand the shelf above your message to follow tasks and direct chats,
  see how long the current step has been running or open a thread that needs you.

### Changed

- **Terminals on iPhone.** Watch is on by default for paired operator phones with no saved terminal choices.
  In Settings → Terminals, turn access off or use a passkey to allow typing.
- **Simpler Mac settings.** Find Touch ID approvals and the background service in Settings → General.
  Project settings now hide unsupported network controls and no longer change agent defaults for all projects.

### Fixed

- **Typed keys on Mac.** A failed refresh no longer closes a direct chat and clears a key you're entering.
- **Lead chat on Mac.** Opening a sheet just after sending a message could freeze the window.
- **Following replies.** On Mac, resizing the window keeps the newest reply in view. On iOS 17, so does cancelling a
  drag at the end of a chat.
- **Paused tasks.** They keep their label on the web and no longer count as live.
- **Badly written answers.** A question, a stop or a review an agent words badly still reaches you.
- **Stopped reviews.** Stopping a review stops it: nothing it found is added, and nothing is sent back.
- **Kept results.** A repair that stops because of a problem on the computer keeps the result it already had.
- **Screenshots as proof.** They count only when the build's own agent took them for that result.

## 0.9.261 — 2026-12-28

Read a thread on one device and its alerts clear on all of them, and repaired builds always get their review.

### New

- **Read once across devices.** Open a thread on Mac or iPhone to clear its alerts on your devices.
  Questions and approvals stay in For you and its count. Only unread items count toward the badge.

### Fixed

- **Repaired builds get their review.** When a check failed for a reason outside the code and you put it right, the next
  attempt ended as done with no review. It now goes to review like any other build.
- **Watch stops on time.** `toolroll watch --for` could run on for as long as something from a crashed build was still
  running. It now ends, and the next watch picks that build up.

## 0.9.260 — 2026-12-28

Workflows you can read, adjust and ask about on iPhone, and work that survives crashes and a busy database.

### New

- **Before and after on iPhone.** A result shows its after screenshot. Hold it to see before, highlight what changed, or
  tap Inspect to compare them full screen.
- **Workflow options.** Weekly upkeep has four switches, such as Security audit, all off at first. They are part of what
  you approve, so on iPhone a flip saves at once and counts from the next run.
- **Workflows at a glance on iPhone.** A workflow opens on what it does, when it runs and who merges, with its options
  below. Change those there; its steps are one tap further in.
- **Ask for a workflow change on iPhone.** Type it at the bottom of a workflow's page. You see what changes before you
  save it. What touches a script, a secret or another project waits in the Lead chat on your Mac.

### Changed

- **Workflows carry on after a restart.** A step that can safely run twice runs again. A script, email or call that may
  have gone through never repeats by itself: the card says where to look, or takes its own path for a failure.
- **Shorter MCP tool list.** `toolroll mcp` lists 12 tools instead of 38, so an agent reads less on every turn.
  `find_tools` describes the rest; `call_read_tool` and `call_write_tool` run them.
- **Schedules turned back on.** A workflow's schedule waits for its next time. It used to run at once when a time had
  passed while it was off.

### Fixed

- **Weekly upkeep can be created on the web.** Its page refused every package manager with "Choose npm, pip or cargo."
- **Starts no longer block others.** Starting a plan or build could stop other work with "database is locked" while
  Toolroll read your project. It now reads the project first and saves in a moment.
- **Tasks no longer stall at start.** When the database is busy as a task starts, the task starts again within seconds.
  It used to wait 15 minutes while its page said an agent was working on it.
- **Work starts on a busy computer.** The first agent after a restart could be refused with "Protection for Toolroll’s
  files is unavailable" when the computer was slow for a moment. Toolroll now checks a second time.
- **Finished builds survive a crash.** A build stopped right after its work was saved could fail or run again. It now
  carries on from the saved work. After three stops in a row, Toolroll keeps the work and tells you.
- **Messages and steps survive a busy database.** A chat message or workflow step that meets one now waits a moment and
  runs once. A finished answer is kept. Before, an answer could be lost, and a running chat could stop the console.

### Action needed

- **MCP clients that allow or deny tools by name.** Start it with `toolroll mcp --tools all` to list all 38 again. With
  the short list, `call_write_tool` can still run a tool you deny by name, such as `propose_cancel`.
- **If you go back to an older version.** Saving a workflow there drops its options. Weekly upkeep then runs **Do the
  extras** every week, so pause it or remove that step.

## 0.9.259 — 2026-12-27

Releases can be checked again.

### Fixed

- **The release check runs again.** 0.9.256 stopped each one at its start. For a release you approve with your passkey,
  the check now runs outside the agent protection. Every other check stays inside it.

## 0.9.258 — 2026-12-27

`toolroll release` works again.

### Fixed

- **Releases from a Mac.** `toolroll release` finds GitHub's `gh` when Homebrew installed it. In 0.9.256 it stopped at
  its first step.

## 0.9.257 — 2026-12-27

Threads on iPhone say how they stand again.

### Fixed

- **Thread state on iPhone.** A thread's row says how it stands again, such as "1 of 2 done" or "Message on hold",
  before what the agent is doing.

## 0.9.256 — 2026-12-27

Start a task as a workflow that asks you first, and let agents work with fewer limits.

### New

- **Start a task as a workflow.** In New task on Mac and iPhone, choose New Feature, Bug Fix or Refactor. Agents do the
  steps, and the result waits for your approval with your passkey or password.
- **Steps that ask you first.** Claude reads the request, then asks what must be decided or offers three options. You
  answer on Mac or iPhone, and the build gets your answers.

### Changed

- **A calmer Mac and iPhone.** Threads are grouped under Needs you, Running and Settled, each with a count, and Settled
  starts closed. Every thread shows its project's initials, and its title shows the project it belongs to.
- **Workflows on iPhone.** The Workflows button is at the top beside Pages, a saved workflow can be run or edited in a
  tap, and a started one opens from its card. Settings is now in the More menu.
- **Agents work with fewer limits.** On Mac and Linux, builds can use your files, tools and the internet as you can.
  Toolroll's own data, sign-ins and settings stay closed to them. The security guide says what is open.
- **The Lead says what a step gets.** Its card names a step's saved secrets and browser when they, or the steps before
  it, change, and says if no person approves the build before it. Another script starts without them, unless named.
- **What a script gets.** Choose another script for a workflow step on the web or Mac, and it says at once which saved
  secrets that script gets and whether it may start a browser. Take them away right there.

### Fixed

- **Quick answers to a subagent.** Answer the moment it asks, and its card carries on. It could stay waiting for good.
- **Say it again on Mac and iPhone.** If the block you were adding a step after is deleted while Claude works, the app
  says its place is gone and keeps your words, so you can send them again.
- **Time to save on Linux.** When a terminal closes or a chat's agent is stopped, the programs in it get a moment to
  save before they are ended, as on a Mac.
- **Quick project checks.** A check that passes in a moment is no longer marked as failed on a busy computer.
- **Removing a closed terminal.** A terminal you closed can be removed even when the next one was opened right away, or
  the computer was too busy for a moment to list its programs. If it has to stay, the message says why.
- **Telegram replies on a busy computer.** A message no longer waits minutes for its answer because the database was
  in use for a moment, and a reply isn't sent twice for that reason.

### Action needed

- **Some approvals ask again.** Plans, workflows and releases approved with the old file or network limits stop and
  ask before they go on. Approve each one again.

## 0.9.253 — 2026-12-27

Build workflows from blocks on the web, Mac and iPhone, and say the next step in your own words.

### New

- **Workflows as blocks.** The web, Mac and iPhone show a workflow as a chain of blocks you add, move and fill in. A
  change that would send a blank, cut a block off or go round without an end says so first.
- **Say the next step.** On the web, Mac and iPhone, say what should happen next in a workflow. Claude makes the
  block, and you see it filled in from a real request. Nothing is sent, and nothing changes until you press Keep.
- **Two people, one workflow.** On the web, saving after someone else keeps both changes and says what you both changed.
- **What unblocks the most, first.** For you in the Mac and iPhone apps shows linked tasks as one item, as the web does:
  the approval or failure they wait on leads, with the tasks behind it. Every badge counts them once.
- **Secrets from Mac and iPhone.** Type /secret in a Direct Chat, or paste a key and choose Save it safely.
- **1Password on secret cards.** On the web, Mac or iPhone, choose Use 1Password instead of typing the value.

### Changed

- **Saved secrets need your yes.** An API token can't change a workflow that uses a saved secret. Make the change in
  Workflows. Runs stay as they were.
- **Steps run what you approved.** If a card's result changes after your approval, the card asks you again.
  Code handed in from a computer reaches a step with a saved secret only after a person approves it.

### Fixed

- **Model changes survive a restart.** One waiting for a Direct Chat reply is kept, or you’re asked to choose again.
- **Unreadable waiting messages.** A Direct Chat says when a message waiting in it couldn’t be read or sent.
- **No message sent twice.** Sending again in a Direct Chat after a lost connection no longer repeats the message.
- **First start on a busy disk.** Starting Toolroll no longer says a project's builder stopped because the
  database is locked.
- **Undo in Mac message boxes.** Command-Z works every time. After some launches it did nothing.
- **Shortcuts on every keyboard.** Pasting pictures and terminal shortcuts on the Mac work with Russian and others.
- **Text typed before connecting.** What you type on the Mac’s Home stays in the box when Toolroll starts.
- **Switching accounts.** Switching accounts in the Mac app closes open confirmations.
- **Words stay with their account.** In the Mac app, what you type stays with the account you typed it in.
- **New chats that can’t start.** The Mac’s New work box keeps your words and says why.
- **Tools that stop at the start.** A project tool that closes while Toolroll writes to it no longer stops Toolroll.
- **Unsent text on the Mac.** New work and the Lead tab keep it when you quit. It’s deleted after a week.
- **Signing in again on the Mac.** Unsent text is hidden until you sign in again, and none of it is lost.
- **A password set elsewhere.** The Mac app stops asking you to set one, and offers Approve and build instead.
- **Quotes in a request.** Where an app or web step sends JSON as text inside a setting, quotes in a request can no
  longer change the settings around it.
- **Closed terminals on Linux.** A terminal you closed can be removed again when Toolroll's own programs started
  after it. If something is still working in its folder, the message says which process.
- **Large comparisons keep their place.** Next in a Page's history no longer jumps back to the start when the chat
  updates.

### Action needed

- **One more yes in workflows.** After the update, a card already past an approval with a build asks you once more.

## 0.9.229 — 2026-12-26

Agents can ask for a secret without it ever landing in the chat, and one look carries across every app.

### New

- **Secrets in Direct Chat.** A Claude or Codex chat can ask for a key on a small card. Save it to your Keychain, `.env`
  or GitHub, or use it for one run. The value never enters the chat, and a new chat asks before using a saved one.

### Changed

- **One dark mode on the web.** Cards, fields and lines use the same native colors as the Mac and iPhone apps.
- **Quieter plan approval.** The plan on a task page sits on a soft fill instead of a bright outline.
- **Native colors in the terminal app.** “Needs you” is gold, or your own text color when the terminal doesn't share its
  background.

## 0.9.228 — 2026-12-26

Your files and saved passwords stay safe where a full read of the code found gaps.

### Fixed

- **New files survive a rebase.** `toolroll handoff rebase` stops when Git isn't tracking a new file yet. It used to
  delete it.
- **Damaged files aren't overwritten.** Saving a panel or a standing direction no longer erases the parts of its file
  that Toolroll couldn't read.
- **Declining one request on the Mac.** The other requests waiting beside it stay whole, and a decline that couldn't be
  saved says so.
- **Saved passwords stay with their server.** Change the mail server or the sign-in provider in Settings and Toolroll
  asks for the password or secret again.
- **Keys don't follow redirects.** A project tool, workflow request or sign-in provider that sends Toolroll to another
  address no longer gets your key there.
- **Passwords stay out of the address.** Adding a passkey or checking an agent before its page had finished loading could
  put your password in the address bar.
- **Tokens in saved errors.** The whole sign-in header is hidden, not only its first word.
- **Clicks in a shared browser.** They land where you point when the picture doesn't fill the panel.

## 0.9.227 — 2026-12-26

The Mac approves only the plan in front of you, private keys stay hidden, and the newest features get steadier.

### Changed

- **Faster project memory.** Searches and memory files use the newest 200 decisions and lessons, and say when older
  ones were left out.

### Fixed

- **Approving on the Mac.** The Mac app approves a plan, or accepts a result, only in the version you're looking at. The
  floating card opens the plan first, and changed work asks you to look again.
- **Private keys in finished results.** A file holding a key is hidden in changes, downloads and the Lead's previews,
  older results included. An automatic review that couldn't read part of a change now asks you to look.
- **Needs you after a password.** The page updates again however an approval ends, even if you moved to another card or
  approved on another device. What you were typing stays.
- **Writing on a phone's Home.** A longer message gets the full width instead of a narrow column.
- **Missing screenshots are counted.** A result says how many of its screenshots can't be shown, on every app.
- **Screenshots in Pages.** No duplicates, and one that failed to load can be tried again.
- **Fairer chat costs.** Stopping background work in a Claude chat no longer repeats an earlier charge.
- **Memory files save together.** If one file can't be saved, the others go back to how they were.
- **Waiting on an empty chat.** `toolroll wait` returns at once when a chat has nothing running.

## 0.9.226 — 2026-12-25

Decide where you are: answer in Needs you, see the proof beside the result, and turn Pages into slides.

### New

- **Decide inside Needs you.** Answer a question or approve a plan on its card, on web, Mac and iPhone.
- **Checks and screenshots together.** Open one line in a task or decision to see what ran on that version.
- **Pages as slides.** Present a deck Page, or export any Page to HTML or PDF, from its More menu.
- **Live blocks in Pages.** Show pull request checks, decisions and, for operators, this month's spending.
- **Sort and chart tables.** Choose a column heading in a Page's table to sort it, or show its numbers as a chart.
- **Comment on several lines.** Pick lines in a chat's changes and send your comments together. You're told if the
  code changed since.
- **More slash commands.** Type `/` in a chat for the agent's own commands, or `/swarm`, `/goal` and `/loop` to propose
  work you then approve.
- **Tasks touching the same files.** Running tasks say when they change a file another one is changing.
- **CPU and memory per agent.** See them in Agents → Live and with `toolroll peek --json`.
- **Suggested quick checks.** Adding a project offers up to three checks to review, edit or skip.
- **A second pair of eyes.** With two agents signed in, Settings → Models offers one to review the other's work.
- **Wait and read from the terminal.** Use `toolroll wait --for` and `toolroll read` for tasks, runs, chats and Pages.
- **Share project memory.** `toolroll memory on` writes a project's decisions to a file its agents read. Off until you
  turn it on.

### Changed

- **Restore an old Page.** An earlier version opens as a draft, so nothing changes until you save.
- **Picks are remembered.** Choosing A, B or C in a Page records a project decision. It starts no work.
- **Interrupted Claude replies.** The chat keeps what was written and continues in the same session.
- **Model and effort used.** A run says when it used a different model or effort than you asked for, and why.
- **What a failed reply changed.** Open the changes made before the error, right in the chat.

### Fixed

- **Spending in Pages.** Only operators can read spending through a Page's data. Viewers could before.
- **Library keeps its width.** A search that finds nothing no longer squeezes the page into a narrow column.
- **One approval per version.** Two devices can no longer both approve the same plan.
- **Gemini runs side by side.** Each works in a private folder and can't read your own Gemini sign-in files.
- **Spending limits in Claude chats.** A reply cut short no longer counts as less than it may have used.
- **Private keys in chat changes.** A file holding a key is now hidden whole. Before, part of the key could show.

## 0.9.225 — 2026-12-25

The Lead edits your Pages without losing your words, and you can undo it.

### New

- **Undo the Lead's edits.** Choose Undo on the Page in its reply, on web, Mac and iPhone, for 30 days.

### Changed

- **Edits to one section.** Ask the Lead to add or change part of a Page and the rest stays as it is, including what
  you're writing elsewhere on it.
- **Long Pages in chat.** The Lead can read and edit Pages too long for one reply, part by part.

### Fixed

- **Your newest words stay.** The Lead can no longer replace a Page you changed since it read it.
- **Why a tool can't be reached.** Giving a subagent a tool that can't start now says what went wrong.

## 0.9.224 — 2026-12-25

Quicker to start, and quicker to move between tasks while builds run.

### Changed

- **Faster task switching.** Pages read ahead of your click survive other tasks' updates, and a diff loads when you
  open Changes.
- **Faster startup.** `toolroll up` is ready about a quarter sooner.

### Fixed

- **Sign-in checks on time.** Slow background jobs no longer hold them up.
- **Too much text at once.** Sending more than fits is refused right away with a clear message, not left hanging.

## 0.9.223 — 2026-12-25

### Changed

- **Quicker commands.** `toolroll task`, `status`, `config` and other quick commands start about a third sooner.

## 0.9.222 — 2026-12-25

Workflows from every screen, a Lead that shows its answers, and a console that doesn't freeze.

### New

- **Workflows everywhere.** Start one, or review the Lead's draft, on web, Mac and iPhone.
  The review shows what starts it and every step before you say yes.
- **Work in progress.** Ask the Lead what's running to see busy computers, failed tasks and queued work by project.
- **Lead chat views.** Read tables, charts, facts and notes right in chat on iPhone and Mac.
- **Live build updates.** iPhone Live Activities follow builds in the background.
  Mac and terminal views catch up after a disconnect.

### Changed

- **Calmer Needs you.** Shared blockers appear once and reviews file fewer follow-ups.
  Select similar tasks to accept, retry or archive together.
- **Faster Work page.** It loads sooner, and says why a selected task couldn't be retried or archived.
- **Quick under load.** Pausing tasks, claiming work and opening pages stay responsive during background upkeep.

### Fixed

- **Starts after a busy moment.** An approved task that met a busy database is tried again in a second, not fifteen.
- **Home while signed out.** Each sign-in check that still found an agent signed out made Home read its lists again. Not any more.
- **No freeze while checking integrations.** Pages stay responsive when a check is saved while the database is busy.
- **Selected tasks stay selected** on Home when the page updates while you're choosing.
- **Unsaved edits.** Terminal and chat copies stay when Git may be hiding changes, or Toolroll can't tell.
- **Hidden changes in builds.** A build's check stops and names the file if Git was told to ignore changes to it.
- **Large sparse projects.** Build checks now work when Git leaves out thousands of files.
- **Lead's cache report** counts the last reply even when you close Toolroll right away.

## 0.9.221 — 2026-12-24

Calmer reviews, clearer task status and a steadier chat.

### New
- **Busy machine.** When a builder's quick check fails because the computer was busy, it runs once more by itself.

### Changed
- **Task status.** Every app says Checking or Reviewing while that happens, and neither counts as Needs you.
- **Calmer reviews.** Reviewers see what was already decided, and block only on new problems that matter.
- **Builds** check against the latest main.

### Fixed
- **Chat keeps your place** as new replies arrive, and Jump to latest goes straight to the newest message.
- **Chat history** stays in order after reconnecting, and Show earlier works after switching conversations.
- **Task and project chats** show pins and earlier messages again.
- **Stopping a worker** frees its project within seconds, even when the database is busy.
- **Stopping an agent on Linux** no longer says it is still running because another program was just starting.

## 0.9.219 — 2026-12-24

Pages you can reach, write and watch from anywhere, including the Lead chat.

### New
- **Pages in Lead chat.** When the Lead writes or edits a Page, its card appears in the reply on web, Mac and iPhone.
  Open it beside the chat, and go back to the same place.
- **Pages on iPhone.** Open Pages from For you or Lead, search every project, and start from an outline or ask the Lead.
  Format as you write and tick checklists.
- **Live lists on Pages.** Tasks and Roadmap items on a Page show where they stand now, on web, Mac and iPhone.
- **Evidence on Pages.** Open builds, checks, file changes and pull requests from a Page.
  Saved file changes hide passwords and keys, as chat does.

### Changed
- **Task cards in Lead chat** always say where the task stands, and say Done only when it's complete.

### Fixed
- **iPhone chat** moves smoothly with the keyboard.
- **Chat on a computer** no longer jumps as it opens on a busy machine.
- **Several projects waking together** no longer hold each other up, and stopping Toolroll during a Git check is quick.
- **Roadmap on Pages** shows only work from the Page's project, includes older work and counts each column correctly.
- **Task buttons** such as Define the task are readable again in chat and Work.
- **After a crash**, the helper that checks protected folders stops too.

## 0.9.218 — 2026-12-24

See how a Page changed over time.

### New
- **Page history.** Open a Page in Canvas and choose History, on web, Mac and iPhone.
  Pick any two saved versions to see what was added and removed.

### Changed
- **Release approval** shows GitHub checks that failed before they passed.
  Toolroll checks the approval again before publishing.

### Fixed
- **Release checks** start even when Claude or Codex is signed out, because they don't use an agent.
- **Builders on a busy computer** try once more when Toolroll's engine is slow to start, instead of stopping.
- **Chats** save each change in one step, so deleting, stopping or updating one is quicker on a busy disk.

## 0.9.217 — 2026-12-24

Let Claude handle routine steps, and write Pages right in Canvas.

### New
- **Turbo mode.** In Settings → Project, choose whether Claude can read or edit files, run tests and builds,
  or use local Git without asking. Pause it in the chat at any time.
- **Write in Canvas.** Open a Page and select Edit, or start a new one from Library, on web, Mac and iPhone.
  See what changed before you save. If someone else saved first, compare both versions.

### Fixed
- **Reviews and Roadmap updates** keep moving while the database is busy.

## 0.9.215 — 2026-12-23

See what changed in each version, on every device.

### New
- **What's new on iPhone and Mac.** Each version has its own card. Open it in Settings on iPhone or the Toolroll menu on Mac.

## 0.9.214 — 2026-12-23

See what's new in Toolroll.

### New
- **Follow Toolroll updates.** Open What's new from your account menu to see new features and improvements.

## 0.9.213 — 2026-12-23

A finished build stays finished.

### Fixed
- A build that had finished could be marked as failed when a program its agent left running wrote something afterwards.

## 0.9.212 — 2026-12-23

Toolroll stays quick when several projects work at once.

### Fixed
- With several projects open, Toolroll could stop for seconds while each one waited for a busy database. They no
  longer hold each other up.
- Slack, Discord and Teams no longer say they stopped, or wait up to 30 seconds to reconnect, because the database was
  busy for a moment.

## 0.9.211 — 2026-12-23

Fixes for first tasks on slow computers, Linux checks that run side by side, and answers on the Task page.

### Fixed
- On a busy computer, a task could show Running even though its agent never started. Toolroll now tries again
  automatically.
- First task: on a slow computer the start-up sign-in check could run out of time, and the task was filed without its
  Build card. Filing it now checks your sign-in once more first.
- Linux: a good build is no longer marked as failed because another build's temporary folder went away while a check's
  sandbox was being set up. Setup is tried again for up to 10 seconds; what the sandbox blocks is unchanged.
- Task page: after you answer a question, "has your answer" shows even when a live update removes the question first.
- After a restart, a run that finishes while Toolroll is taking it over is no longer missed.
- The Task page now explains when a project has no branch checked out. Switch to a branch and the task starts
  automatically.

## 0.9.209 — 2026-12-22

Direct Chat can rewind and fork, and Pages open inside Canvas.

### New
- **Rewind or fork a chat.** In Direct Chat, restore the conversation, files or both from an earlier turn,
  or start a new chat from any reply.
- **Direct Chat commands.** Type `/` for `/model`, `/effort`, `/compact` and your project's skills. A meter shows
  how much of the context window the chat has used.
- **Direct Chat notifications.** Your phone and browser tell you when a turn finishes or fails without showing
  the chat's words.
- **Search Direct Chat.** Find messages, replies and titles in Search.
- **Pages in Canvas.** On web, Mac and iPhone, open Pages in Canvas, compare and pick A/B/C options, and attach
  a Page to a Direct Chat or task.
- **Project access in Pages.** Accounts limited to certain projects see only those projects' checks, tasks and spend.
- **Gemini Helium.** Choose Low, Medium, High or Extra High effort in Direct Chat and Settings → Models. Helium
  replaces Gemini 4 Hydrogen as the fast Gemini. Chats saved on Hydrogen keep working.
- **Rank your Roadmap.** The Lead proposes a new queue order or a batch to start on a card. Nothing moves until
  you approve it.

### Changed
- Settings → Models: choose one model for every step, or set Plan, Build, Repair and Review separately, each with its
  own effort.
- Claude Opus and Sonnet 5.6 and GPT-6.3 Astra are the default models. Saved choices stay as they are.
- New Direct Chats default to Opus 5.6 or GPT-6.3 Astra. Claude short names follow the installed CLI.
- The console saves to its database fewer times for each action, and repeat calls with the same API token don't wait
  for a save.
- The console answers requests refused for sign-in type or token scope before saving them to the Audit log.
  A crash can lose pending refusals. Accepted actions keep their existing safeguards.

### Fixed
- Lead and fleet chat discard replies that fail Claude’s format check. No tool calls from those replies run.

### Action needed
- Opus 5.6 requires 30-day data retention. For zero data retention, choose Opus 5.5 in Settings → Models and Direct Chat.

## 0.9.208 — 2026-12-21

Your Lead can look things up, and a Claude Direct Chat is one session in chat and terminal.

### New
- **Web searches in Lead chat.** The Lead can search the web, read pages and read public GitHub while answering.
  Each search appears as a live row.
- **Ask about your code.** The Lead can list, search and read your project's code to answer questions.
- **Switch between Chat and Terminal.** In a Claude Direct Chat on web, Mac and iPhone, both views show the same session.
- **Check your agents.** Run `toolroll doctor` to see each agent's installation, PATH and sign-in, with numbered
  steps to fix what isn't ready.

### Changed
- A message you send while the Lead answers joins that answer in order. Messages still waiting can be moved or removed.
- Stop and Send both show while the Lead works, from the first moment.
- First run: "Agent signed in" is done once any agent that can build is signed in. Lead chat needs Claude Code or Codex.
- When a task can't start because an agent is missing or signed out, the message ends with the numbered fix.
- Web Direct Chat now looks like Lead chat. Task pages show sooner on phones; Lead chat loads right after.

### Fixed
- A tool blocked by the agent's own settings now fails the build instead of passing silently.
- On iPhone, a streaming Direct Chat no longer freezes the app, and bold, italics and code show while a reply streams.
- First run no longer says it couldn't check Claude Code's sign-in on a slow start; it asks again within 30 seconds.
- A terminal session whose transcript is rewritten in place no longer misses new turns.

## 0.9.207 — 2026-12-19

The new Lead chat reaches your iPhone.

### Changed
- On iPhone, the Lead's answers read as plain text, with one live row that names what it's reading and for how long.
  Finished work folds into one sentence you can open, and a step that failed stays in plain sight.

### Fixed
- Lead chat no longer counts one project as two when it reads it twice. Web, Mac and iPhone.

## 0.9.206 — 2026-12-19

Your Lead says what it's checking, on the web and the Mac app. The iPhone app follows in its own update.

### Changed
- Lead chat shows one live row that names what it's reading and how long it has taken. Finished work folds into one
  sentence you can open, and a step that failed stays in plain sight. The list of checkmarks is gone.
- Your message moves to the top when you send it, and the answer grows below it. Scroll up and it stops following.
- Stop and Send sit side by side while the Lead works. Stop keeps the steps already shown.
- Routine updates, such as tasks that finished or were cancelled, share one folded line. Approvals and questions still
  stand on their own.
- The Lead starts each answer about two seconds sooner when you have many projects.

### Fixed
- The Lead knows about up to 48 of your projects. Before, it was told about the first eight and could say another one
  didn't exist.

## 0.9.205 — 2026-12-18

Your iPhone no longer gives up on an approval.

### Changed
- A release page on the web offers "Set up your iPhone" when your iPhone can't approve yet, instead of sending it a
  prompt. If your iPhone isn't set up for notifications, the page says where to find the release.

### Fixed
- iPhone: a release or plan that didn't load offers Try again. Before, one dropped connection said to approve on your Mac,
  which can't approve a release.
- iPhone: a task that is still loading no longer says to answer or unblock it on your Mac.
- iPhone: a release in a project that protects all its work opens its release card, so it can be approved.
- "Approve on your iPhone" on a release page alerts your iPhone right away. Before, it waited up to 5 minutes while you
  were at your Mac, or cancelled the alert already waiting.

## 0.9.204 — 2026-12-18

Sign in to the web console with a passkey.

### New
- **Sign in with a passkey.** On HTTPS, add one in Settings → People and sign-in → Passkeys with Face ID, Touch ID or
  a password manager. Use “Sign in with a passkey” or the Username suggestion. Passwords still work.

### Changed
- Settings → Sessions says when a browser signed in with a passkey. Removing the passkey signs those browsers out.

### Fixed
- The sign-in page's footer is in the app's font.
- Mac app: Needs you lists waiting work from every project. Before, a project filter (opening Canvas sets one) hid the rest.
- Settings pages: opened panels and save rows no longer sit on white strips with text touching the edges.

## 0.9.203 — 2026-12-18

Releases can be approved from your iPhone again.

### Fixed
- A release from main opens its release card on the iPhone, so Face ID approves it. Before, the task page offered the
  ordinary "Approve and build", which the Mac refused, and the web page sends release approvals to the iPhone.

## 0.9.202 — 2026-12-18

Chat opens on your latest message, with nothing jumping.

### Changed
- Chat opens straight on the newest message: no flash of older messages, no jump when the page finishes loading, and
  pinned notes and "Show earlier" are there from the first frame.
- Chat sends less and reads less on open: the page is about a quarter smaller and no longer makes a second request.

### Fixed
- The "New" divider stays put while you read instead of moving the messages a moment after you open a chat.

## 0.9.201 — 2026-12-18

Steadier database clean-up, live pages that stay in their lane, and fewer false alarms.

### Fixed
- The database's write log no longer reads as almost empty while a reader holds it, so clean-up keeps going.
- A chat opened while the engine handled database clean-up takes it back when the engine stops.
- Live page updates run as the server, not as whoever happened to save last.
- A quiet project no longer writes to the database every few seconds just to say nothing changed.

## 0.9.200 — 2026-12-18

Faster iPhone chats, pages that update in place, and Chat reads less.

### Changed
- iPhone: chats open from a saved copy and fill in, instead of waiting on the network. Message text is never written to
  the phone's disk.
- Pages update in place: a task, a result, Work and Chat now take just the change, not a reload of the whole page.
- Chat and Work read less from the database, and the database's write log stays small under heavy reading.

### Fixed
- Chat no longer pulls you down to the newest message after you've scrolled up. Only scrolling back down or
  Jump to the latest message follows new messages again.
- The decision deck tries again when Work is busy instead of saying it couldn't load.

## 0.9.199 — 2026-12-17

Clearer commit titles, and chats and replaced tasks pick up where they left off.

### Fixed
- A build's commit is titled with the goal's first line. Before, it started with the task's id cut mid-word, and the next
  line of the goal ran into it. The task id is now a `Toolroll-Task:` line at the end of the message.
- When Toolroll ends a chat's turn early (a time limit, a crash), the agent's next turn is told the person didn't stop it.
- `toolroll task add --replaces` moves the tasks that waited on the old task over to the new one.

## 0.9.198 — 2026-12-17

Plans start sooner and say why they wait; answers name the agent that asked.

### Changed
- On iPhone, **For you** lists only what waits on you. Running work is under **Running** in the filter menu.
- Planning and research no longer count against a project's limit on builds at once. A plan starts even while the project's
  builds are full, and a build no longer waits behind someone else's plan.
- A build waiting for its project's limit says so: "This project builds 2 tasks at once. It starts when one finishes."
  The task list says "Waiting its turn to start." instead of "Waiting for a builder."

### Fixed
- The first plan in a project you hadn't used for a while could start from old code. Toolroll now waits up to three minutes for
  the latest code and says so. If it still isn't here, it starts from the copy on your Mac.
- On iPhone, a task being planned says **Planning**, not **Running**.
- "… has your answer" names the agent that asked, on the web, iPhone and Mac. Before, it named whichever agent ran last,
  or said "The agent" in chat.

## 0.9.197 — 2026-12-16

Work keeps going through quiet stretches, restarts and used-up plans.

### Changed
- **A quiet agent is checked before it is stopped.** A long test run or build can say nothing for 20 minutes. Toolroll now looks at
  whether its programs are still working and lets them finish. One that is silent and idle, or silent for three hours, is stopped.
- **Planning picks up where it left off after a restart.** The agent continues the same conversation instead of reading the whole
  project again. Research does too. If the code or the agent changed in between, it starts fresh.
- The lead tries stuck work once more before it reaches you. When work stops after failing several times, the lead reads
  why, writes a note on what to do differently, and sets it going once more. The approved plan, agents and limits stay
  the same, and it's one try per plan. The alert waits up to eight minutes for this, then goes out by itself. Work an
  agent ended with its own error, and work you stopped, still waits for you.
- Work that stops again after a retry alerts you again. Before, each task could send that alert only once, ever.
- A used-up Codex plan no longer ends your work. Toolroll asks Codex for its usage when a run stops on a
  limit, and if the plan really is used up, builds, plans and research wait and continue when it resets, with no try
  used. Before, such a build stopped for good, and planning gave up after three quick tries.
- When Codex can't be asked because it's busy with other work, the stopped work tries again every 30 minutes, up to eight
  times, before it counts as a failure. A build keeps its unfinished files for the next try.

## 0.9.196 — 2026-12-16

Good work is no longer thrown away, and limits stop stuck agents, not working ones.

### New
- **Install missing tools.** If a build needs a program like Deno or PostgreSQL, Toolroll asks before going without
  it. Choose Install on the card to install it with Homebrew and continue the build.
- **Wait for another task.** If a build depends on work that hasn't landed, choose to wait in the question.
  The task restarts automatically when that work lands.

### Changed
- **Needs you shows an agent's problem only when you can act on it**, such as an expired sign-in. Anything the agent
  worked around is listed in its result instead.

### Fixed
- **Approve and build works on the iPhone's plan screen.** It always answered that the plan had changed.
- **Multi-line shell commands work inside a Mac build.** They were refused because zsh kept their text in `/tmp`.
- **Good plans are no longer sent back for being long.** A plan could be returned to the agent because one step ran over a
  length limit or wrapped onto a second line, and each rewrite cost about two minutes. Length and line breaks no longer matter.
- **A Gemini or other connected agent isn't stopped at one hour while it is still working.** The overall limit is now six
  hours; one that goes quiet for 15 minutes is still stopped. Tasks approved before this update keep the old limit.
- **Your Mac going to sleep no longer gets an agent stopped for being quiet.** Time asleep doesn't count toward any limit.
- **Automatic reviews finish again.** A review was thrown away when the reviewer, who reads the change but can't run it,
  couldn't say whether the checks passed. Toolroll ran those checks itself, so it now settles that point and tells the reviewer.
- **A requirement the reviewer can't confirm is yours to look at, in plain words.** How a page looks can't be read from code.
  The review and its findings now stand, the result says what to look at, and you can accept it. Nothing finishes by itself
  while something is left to you, and an uncertain answer about a protected file still holds the result.
- **The agent gets your request whole.** A handoff could hide an entire line because a phrase like "a basic checkout" looked
  like a password. Now only the secret itself is masked.
- **In Fast mode on a Mac, a build can prove its own work.** The sandbox stopped it from opening a browser to look at a page, and
  from starting a Postgres of its own to try a database change. Both now work for the build and for the checks that judge it.
  Secure mode still refuses them.
- **A project's check finds the same programs your terminal does.** Started in the background, Toolroll had a shorter list, so
  tests could pass for the agent and then fail in the check with "not found".
- **A build is no longer thrown away over its own screenshots.** When nothing needed changing, the pictures taken to prove it
  counted as an unexplained change, and every try failed.
- **An update that needs no edits finishes like any other build.** It was marked as "nothing built", so it wasn't reviewed and
  never finished by itself.
- **A result with something only you can check no longer finishes by itself.** It could, when the review hadn't judged that item.
  It now waits for your "Looks right".
- **"Update and check again" no longer asks you to approve the same plan twice.** The follow-up forgot how big the task was, so its
  terms looked new. It also kept a large task's follow-up from getting the same effort.
- **Resume is a real button on a stopped build.** It was hidden behind "Preserved work and resume" and looked like plain text.
- **A task that waited for another one stops saying "Blocked by" once that one lands.**
- **In Fast mode, work waiting for another task starts when you land it.** It used to wait until the landing was also pushed to the project's
  remote, and never started in a project without one.
- **A failed check shows its real error.** It often showed one of npm's warnings instead.
- **Work that fell behind main can be updated in one tap,** on the web and iPhone. It used to offer Land it and then refuse.
- **Land it comes back after you switch to Fast mode** on a result whose git command was already shown.
- A finished plan's history said it "stopped unexpectedly". It says the plan was written. Agents without a to-do tool no longer
  look for one or report it missing.

## 0.9.195 — 2026-12-16

You're asked before anything is built on a guess.

### Changed
- **Choices only you can make** (fees, prices, payouts, refunds, what customers are promised) now come to you as a
  question before the plan is finished. Agents no longer pick a number and ask you to check it later.
- **The lead approves a plan for you** only when no draft of it listed such a choice. Any other plan waits for you.
- **The next plan gets your whole answer**, in the words you picked, and the questions nobody has asked you yet.

## 0.9.194 — 2026-12-16

Claude can use your project's own helpers.

### Fixed
- **Project helpers** in `.claude/agents` now work when Claude plans, builds or fixes a task, so a rule such as "have
  the critic review every plan" is followed. Your project's hooks, plugins and permissions still stay out of the run.

## 0.9.193 — 2026-12-16

The Lead's questions reach your iPhone.

### Fixed
- **A question from the Lead** now shows on iPhone as the yellow card, and one tap answers it. Before, the reply said to
  pick an option and showed none.
- **Task shortcuts in Lead chat** are named for their task instead of "Open control".

## 0.9.192 — 2026-12-16

Questions you can't miss, on every screen.

### New
- **Questions on Mac and web.** The iPhone's yellow card tops the task page with who’s asking, the question in
  large type and one-click answers with room for a note.
- **See your answer.** After you reply, “Has your answer” stays on the task page with the agent's name and your choice.

### Fixed
- **The web task page on a phone** no longer puts "Answer the question" on top of the message box.
- **Starting Toolroll** no longer says "database is locked" when two parts of it save something in the same moment.
- **Stopping a chat on Linux** can no longer stop another agent's work that started just after it.

## 0.9.190 — 2026-12-16

A speed release: the slowest pages open several times faster.

### Changed
- **Roadmap, For you and the command menu** find each result's history directly instead of reading the whole audit log.
- **Plans waiting for approval** open without checking every finished task first.
- **Spend and Settings → Models** look each thing up once per page.
- **Home, Search, Archive and task pages** build the shared work list with less repeated work.
- **The audit log** checks its full history in the background, so opening it no longer holds up other pages.

### Fixed
- **"Next" after an approval** no longer offers a finished task that your Needs you list already shows as complete.

## 0.9.189 — 2026-12-15

Answer an agent's question at a glance, sign in on your Mac with Touch ID, and see every agent's plan as it works.

### New
- **Touch ID on your Mac.** The Mac app signs in with the login Toolroll saved on this Mac, once each time it opens.
  Anything that gives more access asks again. Without Touch ID, use your Mac password.
- **Questions first on iPhone.** The task page leads with the question and its choices right below. After you
  answer, your choice and the plan stay on screen while the agent picks the work up.
- **Plans and reasons.** Agents say what they plan to do and why, and you watch each step on web, iPhone and Mac.
- **Shared task status.** Grok and other agents using Toolroll's lead tools read the same status line you do.

### Changed
- **One terminal setting per iPhone.** In Settings → Phone → Terminals, choose Off, Watch only or Watch and control for
  all projects, including new ones. Existing project settings stay in Exceptions.
- **Stages and steps look different.** Stages are one quiet line. The agent's own steps are a list with its progress.

### Fixed
- **The Mac app's top bar follows your theme** when a message shows at the top of a page.

### Action needed
- Update Toolroll and the Mac app together. Phone settings in the new Mac app need Toolroll 0.9.189.

## 0.9.188 — 2026-12-15

See and steer every agent from a new Threads tab on iPhone, with live progress and clearer cards.

### New
- **Threads on iPhone.** Every chat and task in one tab, grouped by waiting for you, busy and finished. Tap one in Lead
  to slide straight into it, and go back to where you were.
- **Live progress.** Lead and Threads show each agent's current step and when it last moved, and say when the agent has
  your answer and when it has used it.
- **Agents have faces.** The agent on a task looks at you with a question when something needs you, on iPhone and iPad.

### Changed
- **Real buttons on cards,** which follow your theme. Agents and theme files can restyle them.
- **One question mark** for everything waiting on you, on iPhone, Mac, web and the terminal app.
- **One status line.** The live view, the task page and notifications describe an agent in the same words, and name what
  is blocked.

### Fixed
- **The plan keeps up on long runs** instead of staying on its first step.
- **A plan or result too long for its card opens its task,** where you read all of it before you approve.
- **Sending always shows your message,** even when you had scrolled up.
- **Lead chat on iPad** no longer runs under the sidebar.

## 0.9.187 — 2026-12-15

Use your Direct Chats from iPhone.

### New
- **Direct Chat on iPhone.** Read the whole request on the lead's card, tap Start chat and follow the reply as it's
  written. Send, queue and stop messages and see the changed files. Your Direct Chats are in the Lead tab's list.

## 0.9.186 — 2026-12-15

Clear a list on iPhone as fast as you can swipe.

### Fixed
- **Archiving several items in a row on iPhone** no longer stops with "You're going quickly". Archive, delete and pin
  have their own, much higher limit, and a swipe waits for the one before it instead of being refused.
- **Tasks the lead points to open on your iPhone.** They're one list instead of a card each, and "Open on Mac" is gone
  from cards that open here. Copy the link from the row's menu.

## 0.9.185 — 2026-12-15

Chat no longer stops to confirm a cost, results open faster, and builds survive a crash or restart.

### New
- **Builds pick up where they left off.** After a crash, restart or quit, a build continues the same agent conversation
  instead of starting over. Planning and scouting still start again.
- **Monthly project costs.** Run `toolroll spend --project <path>` to see what one project cost this month.

### Changed
- **Results open much faster** in large workspaces.
- **Shorter Stop and Resume cards in Lead chat.** They say plainly what will happen, and Stop on iPhone
  takes one tap.

### Fixed
- **Chat never pauses to confirm a cost.** An unknown cost counts as an estimate against your limits, is labelled
  **Estimated**, and is replaced by the final bill when there is one.
- **A failed result says why on iPhone.** It names the test that failed in plain words, says when it only ran out of time, and offers Send back to fix instead of an Accept that would be refused. What changed and the screenshots come before the output.
- **A result's screenshots and failed check output show on iPhone.** They loaded only when every check had passed.
- **Work opens while agents are busy.** It no longer shows "Work is unavailable" when tasks change as the page loads.
- **Your Lead conversation stays** when you add, remove or reorder projects.
- **Themes fill the whole Lead chat on iPhone,** including behind the keyboard, and light themes show the message box clearly.
- **Two Toolroll processes can't run agents in one checkout,** and a task restarts only once its checkout is free.
- **Quitting Toolroll stops its agents** and keeps their work for next time.

## 0.9.184 — 2026-12-14

Lead chat updates live, says what it is doing, and groups automatic updates.

### Changed
- **Useful steps in Lead chat.** Each step names the project or task being read, repeated reads share one row, and the
  status line says whether the lead is waiting, thinking or writing.
- **Automatic updates arrive together.** Changes that land close together become one message, such as
  "Automatic update · 4 tasks"; urgent ones come sooner, and your own messages go first.

### Fixed
- **Lead chat on iPhone updates by itself.** Steps, words and new messages appear without switching screens, including
  after a dropped connection or a trip out of the app.
- **Gemini replies appear as they are written**, and long ones are no longer cut off.
- **A Gemini reply that times out no longer pauses chat** when Toolroll can show no paid key was used. If chat does
  pause, iPhone has a **Review cost** button.
- **iPhone finds your Mac more reliably.** Toolroll stops announcing an address once it quits, even after a crash.

## 0.9.183 — 2026-12-14

Your chosen theme now colours every screen on iPhone, Mac and the terminal app.

### Fixed
- **Themes everywhere on iPhone.** Work, Lead (including the strip behind the message box), Roadmap, tasks, Terminals,
  Settings and sheets use the theme's background and cards instead of plain black. Switching themes in Settings applies live.
- **Themes everywhere on Mac.** The window, lists, cards, chat and its message box, Settings, sheets, Activity, Roadmap,
  Decide and the area around terminals follow the theme; the toolbar and window controls stay native.
- **Themes everywhere in the terminal app.** Panes, sheets, dialogs, input rows and the status bar use the theme's
  colours instead of the terminal's default black, with fallbacks for 256- and 16-colour terminals.
- **Readable buttons on themed dark mode.** Main buttons on iPhone use dark text on the bright theme colours.

The System theme looks exactly as before.

## 0.9.182 — 2026-12-14

Watch and control your Mac's terminals from iPhone with explicit access and passkey sign-in.

### New
- **iPhone terminal.** Watch your Mac's terminals from Work → More → Terminals or a task's Terminal row. Take control
  with a passkey. Use the key row (Esc/Tab/Ctrl/Alt/arrows), landscape, Find, text size and copy/paste.
- **Choose devices and projects.** Access defaults off for each device and project. Turn it on in Settings → Phone →
  Terminal access on your Mac. Start new shells on the Mac.
- **One writer at a time.** Only one device types in a terminal at once. After a disconnect, nothing is resent
  until you review the screen and take control again.

## 0.9.181 — 2026-12-14

Quick actions on every iPhone list, a steadier chat bar, and a fixed model picker.

### New
- **Pin, archive, delete, and restore on every iPhone list.** Swipe or long-press tasks in Work and Activity,
  conversations in Lead → **Conversations**, and items on Roadmap to organize them; recover items from **Archived**.

### Improved
- **Solid iPhone chat bar.** The message box on Work and Lead stays anchored with a clean bottom edge and keeps
  scrolling text out of the input area while reading or typing.
- **Real Mac display name.** Paired iPhones show your Mac's actual computer name (including apostrophes) instead of a
  hyphen-stripped hostname.

### Fixed
- **iPhone model picker.** Tapping a role in Settings → **Agents & Models** or Lead settings now opens a searchable
  sheet instead of a squashed popover over the back button (Activity, 1Password fill, and shortcuts use sheets too).

## 0.9.180 — 2026-12-14

Faster, sharper terminals powered by Ghostty on Mac and read-only live output on iPhone.

### New
- **Ghostty terminal on Mac.** Mac terminals now use Ghostty's Metal renderer by default, with ⌘T for a new shell tab,
  ⌘J for the terminal drawer, and split terminal panes. Switch back to SwiftTerm anytime in Settings → Appearance.
- **Read-only live Output on iPhone.** Open a running task, tap **Watch live output**, and switch to **Output** to read
  colour terminal logs, search with ⌘F or the magnifying glass, and select text to copy.
- **Option-as-Meta setting.** Left Option acts as Meta while Right Option types native characters and accents; change
  it anytime in Settings → Keyboard.

### Improved
- **Cleaner Mac terminal chrome.** Shells open directly into your prompt with matched light/dark theme contrast and a
  quiet footer when a session exits.
- **Input and paste reliability.** Mouse-selected IME candidates commit cleanly, dead-key accents pass through, and
  large bracketed pastes finish cleanly even when you switch panes mid-paste.

### Fixed
- Live terminal sessions fall back to your account's login shell when `$SHELL` is missing instead of dropping into Bash.

## 0.9.179 — 2026-12-14

Start a fresh lead anywhere, see every status the same way, and add pstack in one click.

### New
- **New conversation and New lead.** iPhone: tap Lead at the top. Mac: File menu or ⇧⌘N. Web: the chat header. The
  old conversation stays under Earlier, read-only, instead of being wiped.
- **pstack in one click.** Settings → Plug-ins → Recommended, or `toolroll plugin install pstack`. Skills can now be
  up to 8 MB with 1 MB files; a skill that's still too big is skipped with a note instead of failing the plug-in.
- **Notifications by state.** Settings → Notifications chooses which states show in your lists, on web, iPhone and
  Mac. On the web, alerts and sound are for Needs you; Done, Error and Working alerts are coming.
- **Mac panes.** View → Pane splits right (⌘D) or down (⇧⌘D), zooms, moves and closes panes. A pane holds a chat,
  a document or a CLI session; the terminal stays on ⌘T. The focused pane is the bright one and takes your typing.

### Improved
- **One status language.** Working, Needs you, Error and Done use the same symbols and colours on every app.
- **iPhone Lead.** The message box stays above the keyboard, a tap on the conversation closes the keyboard, and the
  title is the standard iOS menu for projects, earlier conversations and lead settings.
- Plug-ins from Claude Code and Cursor layouts both install; GitHub imports no longer stall on rate limits.

### Fixed
- The iPhone Lead tab no longer shows an empty black area in long conversations or at large text sizes.
- The web warning about an old Node SQLite is one line, with the steps under How to fix.
- Quote selected lines in a message is now ⌘' (Ctrl+' on web elsewhere). ⇧⌘Q is the Mac's Log Out.

## 0.9.178 — 2026-12-14

Decide anything that waits on you from your iPhone or Mac, in a calmer, more native app.

### New
- **Workflow decisions on iPhone and Mac.** A workflow card waiting on you sits in Needs you; open it to approve, send
  back, pick an option or reply. On iPhone each choice is signed with Face ID for exactly that card.
- **Fast approvals.** Settings → Approvals and safety → Fast: one Face ID covers routine plan approvals for an hour;
  access changes, deletes, controlling your Mac and releases that aren't green still ask every time.
- **One Needs-you count.** The badge, the Needs you filter and the deck count the same things on every surface,
  workflow decisions and held releases included.
- **Computer use: View (preview, off by default).** Allow an app and pair the Mac, and an agent can ask to see exactly
  one window — never control. It pauses when you type or move the mouse; ⌘⎋ stops it outright.

### Improved
- **iPhone Work.** The title names the project you're looking at (tap to switch); status and sort live in ⋯, and
  tasks and workflow decisions read alike.
- **Polish everywhere.** Text boxes stand out by their fill in light and dark, cards drop their outlines, buttons say
  the same words on iPhone, Mac and web, and sheets open only as tall as they need.
- **Lead chat.** A jump-to-latest button, quieter grey badges, and the Needs you count rolls down as you clear it.
- Text an agent reads on screen is treated as untrusted and kept out of logs; licences are checked across npm, Rust
  and Swift dependencies.

### Fixed
- Voice input on iPhone and Mac no longer crashes when you tap the microphone.
- Settings rows keep their icons instead of a clock for "not set up yet", and chat's send button is an arrow again.

## 0.9.177 — 2026-12-13

Find and do anything from one place, and a proper Settings window on the Mac.

### New
- **Search does things now.** ⌘K finds tasks, projects, flows and settings and lists what you can do with each:
  open, review, stop, hand off and more. Only actions you're allowed to take are shown, and approvals still open
  their usual review — nothing is approved from the list.
- **Settings on the Mac.** ⌘, opens a Settings window with General, Appearance, Agents & Lead, Keyboard,
  Notifications and Connection & Account, and reopens on the pane you used last.

### Improved
- Mac command palette actions are named in plain words ("Open terminal", "Apply result", "Ask on iPhone for
  approval") and grouped by the view you're in.
- An agent's last words never show a folder name that runs straight into a drive or a home folder.

## 0.9.176 — 2026-12-13

Faster to drive from the keyboard, easier to get around on a phone, and calmer pages.

### New
- **Answer what needs you from the keyboard.** Number keys pick an option, Enter confirms, and Save & next moves
  through several questions at once. Approvals still open one at a time and ask for your passkey.
- **The full set of shortcuts on the web** (⌘1–5 for Home, Library, Chat, Agents and Settings, ⌘N, ⌘/ and more),
  with a searchable Keyboard Shortcuts page where you can change them.
- **A tab bar on phones** in the web app — Home, Library, Chat, Agents and Search — with Settings as a sheet.
- **Our measured speed numbers are published** in the docs, with how they're measured.

### Improved
- Buttons follow one quieter style, with one main action per screen.
- Clear, recoverable error screens instead of blank pages.
- Empty screens on the Mac explain what goes there and what to do.
- Settings: General draws its first frame sooner; the theme gallery loads after.

## 0.9.175 — 2026-12-13

Pick your theme, find and quote what you need faster, and shared threads are back.

### New
- **Themes you can pick.** Settings → Appearance shows every theme with a live preview: System plus Apricot Press,
  Fern Print, Night Ferry, Orchard Blush, Salt Air and Violet Index. Choose Auto, Light or Dark, and Glass or Classic.
  Your choice follows you on the web, Mac and iPhone; the terminal app uses the same names. New installs offer
  "Customize the look" once after setup.
- **Esc stops a running turn** in chat, on the web, Mac, iPhone and in the terminal app.
- **Quote a selection:** select lines in a file or a diff and quote them in your message (⌘⇧Q).
- **Find in the terminal** with ⌘F (Ctrl+Shift+F elsewhere).
- **Undo in drafts** keeps working after you switch away from a chat and come back.
- **Open a changed file's diff** straight from an agent's reply.
- **Add a provider from the model picker.**
- **Token use** (input, cached and output) in a conversation's details.
- **Notifications only when something needs you,** an option for the iPhone and Mac.
- **Keep images at full resolution,** an option for attachments and captures.
- **Reorder queued messages** before they run.
- **Shared threads and leads are back** in Chat and Agents.

### Changed
- On the slow phone profile over HTTP/1.1, Work was ready for input in 677 ms, down from 806 ms in 0.9.173.
  General first painted in 316 ms, up from 276 ms. [See all timings and the method](docs/speed.md).

### Fixed
- Opening the direct chats page no longer starts an agent's command-line tool in the background.

## 0.9.174 — 2026-12-12

One design language for web, Mac, iPhone and the terminal, a native look, themes, and new controls on the iPhone.

### New
- **One native look everywhere.** Web, Mac, iPhone and the terminal now share one design language. On Mac and
  iPhone Toolroll uses the system's own colours, materials and your accent colour. The web uses your system font
  and follows your light or dark setting.
- **Themes.** Preview six built-in themes at /kits. Choosing a theme comes next.
- **iPhone: agents and models.** Settings is now one searchable list like the iPhone's own Settings. Choose which
  model plans, builds and reviews, for all projects or one project, and pick the lead's model. The ⌄ beside Lead
  switches the project a conversation is about.
- **Mac: Manage Permissions.** A guide shows which permissions Toolroll uses and why. Grant… opens the right page
  of System Settings and puts the steps right beside it. Find it after setup and in Settings → Permissions.
- **Home shows one decision at a time,** with its actions next to its result, and live project activity in the
  sidebar and the phone toolbar.
- **Library (first cut).** Canvases, investigations, references and files you sent in chat in one place, with
  search. Home, Library, Chat, Agents and Settings now sit side by side in the web app.
- **Activity on the Mac** opens with ⌘. and a shared paged Work card on Mac and iPhone.
- **Storage settings on macOS** offer a one-time "Check app folders" to find links hidden inside app folders.

### Fixed
- **No more macOS privacy and keychain prompts** from Toolroll's own checks and tests. The storage check no longer
  looks inside private app folders, and test browsers never touch your login keychain.

## 0.9.173 — 2026-12-12

Work lists refresh as fast as before 0.9.172, without bringing back the freezes.

### Fixed
- **Work list refreshes:** a refresh no longer reads your work twice when something unrelated is saved at the same moment,
  and the first Work load after Toolroll starts or updates no longer waits for background readers to warm up.
  Health checks stay fast while a list loads.

## 0.9.172 — 2026-12-12

Toolroll never stutters while it loads your work, and the Mac, iPhone and web apps look and feel native.

### Changed
- **No more freezes:** the Work list, Board, Deck and phone list are read on background workers, so a large workspace
  never pauses other pages, live updates or health checks. Repeat visits answer from the last result while nothing changed.
- **Sign-in checks run off the main thread:** checking whether Claude Code, Codex and other agents are signed in no longer
  pauses the console, at startup or when you press Check now.
- **Work, Results and approvals on the web:** status is a small symbol (check, cross, needs-you) instead of coloured pills,
  in native inset lists; results lead with the evidence; approvals show plain terms instead of meters.
- **Roadmap, Archive, Chat, Agents, Spend and Settings on the web:** one empty state per screen with the next step, quieter
  headers and the same native lists and symbols.
- **Mac app:** a native sidebar and toolbar, and one Agents section with each agent's real logo and simple "Plans with",
  "Builds with" and "Reviews with" model menus.
- **iPhone app:** inset lists with status symbols, a native Needs you / All picker, and the tab bar no longer covers
  Approve or Accept on task screens.

### Fixed
- **Mac demo** shows only sample projects: it no longer shows this Mac's name or your real folders.
- **iPhone builds for the Canvas** work again (the shared demo data bundle had a layout iOS refused to sign).

## 0.9.171 — 2026-12-11

Nothing you type gets lost, Canvas pins stay exact, and capturing your app is safe by default.

### Changed
- **Drafts are kept until delivered:** on the Mac, web and iPhone, what you write to start or steer work stays in the box
  until Toolroll confirms it, with Retry on failure; a retry never files the same task or message twice.
- **Direct Chat on the Mac:** a message sent while the agent is answering is queued ("Send after turn"), editable, and
  sent once when the turn ends.
- **Canvas pins:** a pin stays on the exact screenshot and layout it was made on, a pin becomes "filed" only once its task
  exists, the full note is kept, and older pins still show.
- **Canvas capture:** you approve one capture target per project on the Mac (your dev server's command, folder and port,
  or HTML files). Captures only load that app: never Toolroll itself, other local services or other hosts.

### Fixed
- **Checkouts from an interrupted hand-off** are kept safe until you recover them: nothing removes them or their branch,
  including deleting the project, and Storage shows them with the reason.
- **Automatic completion** skips a result it can't read (and says so) instead of stalling the rest.

## 0.9.170 — 2026-12-11

New tasks start from a ready checkout, and agents can read your Canvas feedback.

### New
- **Agents read the Canvas:** `toolroll canvas list` and `toolroll canvas pins`, and the same reads for agents over MCP and
  for the Lead, show captured screens and the pins left on them. Pin text is shown to agents as quoted, untrusted text;
  drafts stay private. Read-only: agents can't add pins or start captures yet.

### Changed
- **Faster task starts:** Toolroll keeps two clean, up-to-date checkouts ready per project (at most eight and 2 GB),
  so a new task skips creating its checkout. Ready checkouts unused for two days are removed. A checkout that has
  changes, is in use, or was switched to a branch is never touched.

### Fixed
- **Dismissing a reported problem** that fails now says why, right on the item, on the web and iPhone; the item stays
  so you can try again.
- **Process checks** call macOS's own `lsof`, so they no longer depend on PATH.

## 0.9.169 — 2026-12-11

The background worker uses far less CPU, and stuck tests now fail fast.

### Changed
- **Lighter background worker:** with nothing to do, the worker uses about a sixth of the CPU it did, because it no longer
  re-reads every recent result's history every few seconds. Pages answer faster as a result.
- **iPhone Canvas:** now says what you can do there: review captured screens and, as an approver, add pins.

## 0.9.168 — 2026-12-11

The Lead stops failing on its second step, agents can tell you when their tools break, and updates land faster.

### New
- **Agents report broken tools to you:** when a builder, reviewer or the Lead hits a broken tool, missing credential or
  sandbox refusal, it shows up in Needs you as a quoted report. Dismiss it, or it clears once a later run succeeds.
- **Agents see their time and budget:** each step tells builders and the Lead how long they've run and what budget is left.

### Changed
- **Faster updates:** `toolroll update` and the release check read npm's newest version directly, so a fresh release is
  picked up minutes sooner. Downloads still have to match npm's recorded checksum.
- **Lead effort is sent:** the effort you pick for the Lead now reaches the Anthropic API.

### Fixed
- **Lead tool steps:** the Lead no longer fails with an API error on its second tool step.
- **Long replies:** a Lead reply cut off at the length limit, or refused, now says so instead of looking finished.
- **Spend:** prices follow the live model catalog; old saved prices for Claude Opus 5, Sonnet 5 and GPT-5.2 are corrected,
  and cache writes are charged at the right rate.

## 0.9.167 — 2026-12-11

Builders check their own work on current main, bug fixes name their root cause, and you can measure the Lead.

### New
- **Lead head-to-head evals** (`toolroll evals compare`): the same tasks through the Lead, Claude, Codex and Neon alone,
  with quality, cost and time, tied to the exact build; real runs obey your spend settings and budgets.
- **Committee mode** for hard plans (opt-in): two planners draft independently and a third combines them, with every
  disagreement shown on the plan. It never approves anything and checks your budget before each planner.

### Changed
- Before handing off, a builder brings its work up to date with current main and runs your quick checks; a failure goes
  back to it once, in the same session.
- Bug-fix handoffs state the root cause and what else was checked; a missing root cause becomes a review finding.
- An optional independent final review by a different model runs once over the whole change; if no second model is
  set up it shows as blocked instead of silently skipping, and disagreements come to you with both views.
- About 280 more lines of unused code removed.

## 0.9.166 — 2026-12-11

Reviews that can't touch your work, Move to Roadmap with a real Archive, Grok Bot control, and updates minutes after release.

### New
- **Move to Roadmap**: send a task that isn't running to the Roadmap — a new Inbox item or one you pick — with its history
  linked; it leaves Needs you. **Archive** is now its own place next to Work and Roadmap, with search and Restore.
- **Control Toolroll from Grok Bot**: `toolroll grok connect` gives a Grok Bot read, file, steer and send-back access as
  "Grok Bot via you"; it can never approve, accept, release, change settings or spend. Setup in docs/grok-bot.

### Changed
- Automatic reviews run in their own read-only checkout under the OS sandbox on Mac and Linux, and can only run your
  approved checks; a violated required invariant or a missing close proposal keeps a finding open.
- `toolroll update` installs a new release as soon as it is published, using the GitHub copy only when it matches the
  file npm recorded byte for byte.

## 0.9.165 — 2026-12-11

A leaner Toolroll: about 2,400 lines of unused and duplicated code removed, with no change in behaviour.

### Changed
- Unused screens, presenters, queries and an unreachable experiment are gone, and code that existed twice now
  lives in one place, so pages load a little less code. Nothing you use changes.

## 0.9.164 — 2026-12-11

The console answers right away, work waits for what it depends on, and nothing stalls without telling you.

### New
- A task can **wait until another task lands on main**, not just finish; the task page and CLI say what it waits for.
- **Stalled tasks show in Needs you**: a task that could run but keeps being skipped tells you why, once.

### Changed
- The console answers within seconds of starting, before every project has been checked; projects still being
  checked say so, and ones that couldn't be reached show Unavailable.
- When the main agent is out of quota, work goes to your approved fallback straight away instead of waiting.
- A release stops early with the reason when its check can't start.
- Follow-ups wait until the work they follow is on main, and move to its replacement if it was redone.

### Fixed
- Update health only passes when the marker, heartbeat and registration all come from the same worker.

## 0.9.163 — 2026-12-11

The Roadmap on iPhone and iPad, one clear action on every decision, and full control from your phone.

### New
- **Roadmap on iPhone and iPad**: a Roadmap tab with grouped list and swipe actions (move, priority, turn into task),
  a board on iPad with drag and keyboard shortcuts, and a Next up widget that shows only counts when titles are hidden.
- **Add to Roadmap** from any app's share sheet or Shortcuts: it opens a filled-in draft and never files by itself.

### Changed
- The **Decision Card** is the default on the task page and the phone: one primary action, and a plan that changed
  after your notes opens with what changed showing.
- From the phone you can pause, resume and unblock work, and triage moves to the next decision on its own.

### Fixed
- An update approved on the phone applies only to the attempt you approved, never a later or replayed one.
- Releases reuse the binaries CI already built for the same commit, so publishing takes minutes.

## 0.9.162 — 2026-12-10

The Roadmap on the Mac, work that never silently stops, and faster releases.

### New
- **Roadmap in the Mac app**: board and list, inspector, ⌘K actions, ⌘Z undo, the same Linear shortcuts as the web,
  and Swipe to decide with a two-finger swipe or ←/→.
- `toolroll doctor` shows the private-data check: each app folder's last result and which program needs Full Disk Access.

### Changed
- When Toolroll can't finish reading another app's data (Safari and others), builds keep running with that whole
  folder blocked, instead of every build being refused; it explains once which program needs Full Disk Access.
- Roadmap grouping and sorting cover all items, not just the loaded page; every shortcut shown in help works.
- The worker log names why a build couldn't start, and identical lines repeat at most once every 5 minutes.

### Fixed
- A review picked up after a restart checks that it saw the whole change, like a fresh review.

## 0.9.161 — 2026-12-10

Swipe to decide, reviews that read only your change, and a leaner disk.

### New
- **Swipe to decide** (Settings → Appearance, per device): approvals, decisions and Roadmap Inbox as a card deck on
  web, iPhone and iPad; swipe or ←/→, 4-second Undo, and gated cards open their page instead of deciding.
- **Checkouts** can be removed after **2 days idle**, and finished checkouts are cleaned up oldest-first when the disk
  runs low (Settings → Storage; saved, clean work only).

### Changed
- Reviews read only the task's own change (against current main), and large changes are reviewed part by part;
  a review that misses a part reads "incomplete", never approved.
- Closing a finding shows the exact round, commit and scope it applies to; sent-back results leave Needs you.
- A failed or expired agent check tells you, with a way to recover, and names the real reason the agent stopped.

### Fixed
- Deleting a project also deletes its Roadmap items; your own Roadmap import no longer counts toward the agent cap.
- A revoked project binding is honoured on every watch renewal; a failed update marker write is retried.
- Investigate mode notices in-place edits to ignored files; the launchd ProcessType fix reads only the top level.

## 0.9.160 — 2026-12-10

The Roadmap: plan, triage, and turn items into tasks across a Linear-style board, list, CLI, Lead chat, and MCP.

### New
- **Roadmap** (`/roadmap`, `/roadmap/:id`, `toolroll roadmap`): Linear-style board and grouped-list views, detail sheet
  with sub-items, dependencies, typed schemas, drag-and-drop with Undo, bulk actions, and full keyboard shortcuts.
- **Turn into task** (`t` on any Roadmap item or `toolroll roadmap promote`) previews and files a task with linked
  status badges and stale-change protection, plus opt-in per-board status sync that updates items as tasks finish.
- Agents can file Roadmap items into **Inbox** from Lead chat, Person MCP, and Coordinator MCP under shared hourly
  quotas, and automatic review and handoff follow-ups capture into **Inbox** (redacted and recursion-guarded).
- **Display** options (board/list, grouping, swimlanes, properties), **+ Filter** with Lead natural-language filter
  preview, personal and shared **Saved views**, preview-first Markdown **Import**, and per-project board split.

### Changed
- Global shortcut `c` now opens New task (alias of `n`, retiring legacy `c` accept), `g r` opens **Roadmap** from
  anywhere (including **⌘K** and the terminal workbench), and Lead task proposals accept per-task builder/reviewer picks.

## 0.9.159 — 2026-12-09

Warm Lead and builder sessions across steps and retries, and a unified candidate-bound review findings gate.

### New
- Subscription-path Lead replies keep one live session per reply (long-lived `stream-json` on Claude and reply-private
  resumed threads on Codex) so multi-step replies in Lead chat stay fast and keep prompt caches warm.
- Builder retries after a park, service stop, repair, review send-back, or same-scope revision resume the task's
  isolated session across Claude, Codex, OpenRouter, Pi, and ACP while keeping sessions isolated per task and repo.

### Changed
- Lead chat sends full project `DATA` once per session/reply and appends compact deterministic deltas on later turns
  and post-tool refreshes, preserving cached prefixes across multi-step answers.
- Automatic reviews record candidate-bound passes (`reviewed_head` and `scope_digest`), classify findings fail-closed,
  verify builder `findingReplies` against real git diffs, and gate task completion, Work readiness, and deploys on it.
- Closing a review finding (on the task page or via `toolroll finding close`) requires the exact round, run, head, and
  scope digest shown to the person, and surfaces unresolved candidate-specific waivers clearly.

### Fixed
- Failed primary reviews, stale reviewed heads/scopes, and unanswered or escalated blockers can no longer be bypassed
  by a clean later review or manual completion, while repeated HIGHs across sibling candidates stay closable.
- Handing back a review interrupted by a service stop, crash, or runtime switch clears `review_pass.reviewer_run`
  alongside `build_review` so the pass reruns cleanly.

## 0.9.158 — 2026-12-09

The Rust engine supervises live runs natively; Lead handoffs, results, and wakes are typed and immediate.

### New
- Worker run supervision, detached run-host watching, and process liveness/occupancy checks now run in the bundled
  Rust engine (`toolroll-engine`), while runs started before the upgrade stay on the legacy supervisor until they exit.
- Completed and failed builds emit compact, verified done receipts that wake the Lead immediately via `WakeHub` instead
  of waiting on a full-queue sweep, speeding up automatic follow-through in Lead chat.

### Changed
- Task handoffs (`toolroll task handoff` and Lead proposals) use a single typed intent brief with read-only enforcement
  for `investigate` mode and a strict, bounded `HandoffResult` contract (storing agent `findingReplies` as data only).

### Fixed
- Run custody, hosted lease fencing, crash-replay settlement, and operator stop forwarding stay bound to the exact
  launch and claim generation across worker restarts, `toolroll update`, and rollbacks.

## 0.9.157 — 2026-12-09

Fenced follow-up checks, warm Lead prompt caches, and fast self-cleaning storage.

### New
- `toolroll lead cache` and **Settings → Spend** show 7-day Lead prompt-cache hit rates by path and model, and surface
  cache-rate drops under Needs you.

### Changed
- Lead replies keep one model, effort, and tool set per reply with deterministic context and the clock in the tail so
  prompt caches stay warm; quick escalations hand off cleanly as a new reply.
- Automatic reviews settle through one path (including clean first rounds and adopted reviews), filing one plan-first
  follow-up for remaining MEDIUM/LOW findings without recursion and carrying up to 40 findings (HIGHs first) into briefs.

### Fixed
- Follow-up and batch checks (on the task page and in `toolroll task check`) now run inside the OS sandbox fence so
  setup and verify commands cannot read Toolroll secrets or write outside the checkout.
- Task-page findings now show working **Close** (with note) and **Resend** actions while open or answered, instead of
  hiding controls after an answer or posting invalid text.
- `toolroll storage` uses cached checkout checks within a strict budget so repeat runs answer within 5 s, and
  automatic sweeps now schedule and reclaim clean plan folders in waiting-for-review families instead of reporting nothing.

## 0.9.156 — 2026-12-09

Pick the agents per task, and Toolroll cleans up its own disk.

### New
- `toolroll task add --builder <provider:model> --reviewer <provider:model>` picks who builds and who reviews that
  task from the agents the project allows. The choice shows under "Your pick" on approval, on `toolroll task show`, and on the task page.

### Changed
- Checkouts clean up after themselves on sweeps: a plan's clean folder goes once the plan is recorded, and superseded
  versions drop their clean folders when their branch and commits are safely saved.
- `toolroll storage` answers in seconds instead of minutes.

### Fixed
- An update stuck needing attention no longer blocks a newer one: `toolroll update --yes` to a newer version, or
  `toolroll update --cancel`, closes it once the running service passes its health check, keeping its backup.

## 0.9.155 — 2026-12-09

Updates finish their health check again.

### Fixed
- Startup no longer waits 10 s per project folder macOS won't let the service read: projects are checked in parallel
  and in the background, stay registered, and can still hand over their live runs.
- The background service is marked interactive for macOS, so it isn't throttled under load.
- Stopping the service before its worker has started no longer hangs, so a rollback can complete.
- Startup work is staggered and yields, lease checks win the database first, and a busy renewal pauses new work
  instead of claiming a lease it can't prove.

## 0.9.154 — 2026-12-08

Unpatched Node SQLite warns instead of blocking; the worker stays responsive on unreadable folders and busy loops.

### New
- The Lead starts with your agents, checks, tools and the relevant memory already in view (room-scoped), so a proposal
  takes 2 model calls instead of 3–4; effort and thinking settings now apply to builds, plans, scouts and reviews;
  running agents are told their time, turn and spend limits and warned before a cutoff.

### Changed
- A Node whose SQLite lacks the WAL-reset fix (e.g. distro Node on Alpine, Fedora, or Ubuntu) now warns once per start,
  in `toolroll update`, `install.sh`, `toolroll doctor`/`status`, and as a dismissible console banner, instead of
  refusing to start or restoring an older release. `toolroll update --node <path>` still requires a patched SQLite.

### Fixed
- Deferred-project checks, watch lease heartbeats, Telegram polling, and follow-up passes run off the worker control
  loop; macOS folder-access refusals (`EPERM`/`EACCES`) back off to 30 min and ask once under Needs you (**Try again** / **Remove**).
- `toolroll up` propagates worker shutdown failures instead of reporting a clean stop; abandoned ACP recovery checks
  lease ownership atomically and keeps unnamed project scope across thread handoffs.
- Direct Chat turns with ACP agents (OpenCode, Cursor, Antigravity…) were killed after 15 s; they now use an idle
  watchdog. The Lead's direct API answers are no longer cut at 2,048 tokens and keep thinking blocks.
- Browsers Toolroll launches for tests and captures no longer pop "Keychain Not Found" on macOS; saved Browser Control
  profiles keep the normal keychain.
- ACP model choices and conformance checks are authorized against your organization's allowlist; team rooms never see
  memory from someone's private chats; a project-limited console only sees and removes its own blocked projects.

## 0.9.153 — 2026-12-08

The worker stops looping and stalling; rollback returns to the right release.

### Fixed
- Follow-up work (checks, repairs, release settling) runs once per process instead of once per project every 5 s,
  and each project runs its own checks, so one slow check never holds up another. Worker CPU fell ~85%.
- A task that can't start backs off, says why (e.g. "nested repository at evidence/…"), and after a few identical
  failures stops and asks you once under Needs you ("Can't start", Try again), instead of retrying forever.
- `toolroll update --rollback` returns to the release the service actually ran before, even after an update run
  from a newer command, `--node`-only updates, or a cancelled attempt; pruning keeps every backup a rollback needs.
- A project folder the service can't read is re-checked with backoff instead of every 5 s.

## 0.9.152 — 2026-12-08

A new Rust engine runs dispatch, so the worker no longer freezes.

### New
- The worker's dispatch runs in a Rust engine (`toolroll-engine`, bundled): a task's readiness is kept current as
  it changes and the next one is picked from an index, instead of re-checking the whole queue on every pass. On a
  copy of a busy real install the worker went from ~55 s of every minute blocked to 0.
- `toolroll update --node <path>` moves the background service onto another installed Node in the same verified
  switch (it must run, match the service's architecture and have a patched SQLite).

### Changed
- In Fast mode, changing a project's fallback agents needs no password; turning on paid fallback still does
  (Settings → Project → Fallback agents, or `toolroll project fallback` from your own shell).

### Fixed
- A git write whose repository can't be verified afterwards is told as a git incident ("couldn't verify"), not
  passed over silently; nothing unverified is carried back.
- On a Node that's too old, `up` and `watch` refuse before touching the database; right after an update switched
  them in, they put the previous release back by themselves and say why.

### Action needed
- Toolroll now needs Node 22.23+, 24.21+ or 26: an older Node's SQLite has the WAL-reset bug that can corrupt the
  database. `toolroll update` checks the service's Node first, lists the Node paths it finds, and says the one
  command (`toolroll update --node <path> --yes`); nothing is switched until it passes.

## 0.9.151 — 2026-12-08

The worker and the console stop freezing.

### Fixed
- The worker's housekeeping (recovery, close-out, landed work, slimming, retention, storage sweeps) runs on its own
  thread with its own database connection, so it can never stall the worker's control loop: leases, dispatch and
  watching runs stay responsive. Before this, the worker froze for 20–86 seconds at a time and was restarted every few
  minutes, interrupting planners and builds.
- The console no longer holds the database's write lock for seconds every few seconds: it works out task statuses
  off its main loop and writes only what changed, in short transactions. Its checkout plan runs off its main loop.
- The control loop waits at most a quarter second for the write lock and retries, so nothing can freeze it.
- A landed branch is deleted on the control loop with claims for its task held off, so a build that picks the branch
  up at the same moment never loses it.
- Bulk retention and check-history deletes run in small batches; the storage sweep commits outside macOS's
  background I/O policy; daily retention no longer compacts the database.

Measured on a copy of a real install (650 checkouts, 3.4 GB of evidence): longest worker stall 24 s → 0.07 s, longest
write-lock hold 7.2 s → 0.04 s, dispatch up to 13 s → under 0.1 s.

## 0.9.150 — 2026-12-07

The worker no longer freezes.

### Fixed
- The worker's housekeeping (landed work, checkout slimming, the claim gate) no longer holds the event loop for tens
  of seconds. Folder walks and long loops give the worker turns, unchanged rows are not rewritten, a pass stops after
  a time budget and continues next time, and waits for another process's database write lock no longer stop every
  project. Before this, the supervisor restarted a frozen worker every few minutes, interrupting planners and builds.

## 0.9.149 — 2026-12-07

Send-backs keep their agent session, and launches no longer fail on a busy Mac's storage check.

### New
- A result the automatic review sends back continues in the same agent session (Claude or Codex) in the revision's
  checkout, instead of rebuilding the change from scratch; when that can't happen the task says why.
  `node scripts/send-back-measures.mjs` reports review rounds and revision time, resumed against fresh.
- Finish green results automatically: a project switch that completes results whose checks and review passed.
- In Fast mode a project's fallback agents can be changed without a password, like route changes; turning paid
  fallback on still asks for it.

### Fixed
- The check that keeps other apps' data out of a build has 30 seconds instead of 10; on a busy Mac it timed out and
  refused launches before they started.
- Met-commitment wakes never age out unseen when many are met at once, and a recorded retry still runs after 24 h.
- Finished tasks leave no checkouts behind after their pull request merges; schema migrations on parallel branches
  are caught before they collide; first-run CLI onboarding fixes.

### Changed
- Fewer low-value tests (13 removed: constant and copy checks, exact duplicates); no security test touched.

## 0.9.148 — 2026-12-07

Updates no longer wait for running work: agents keep running across the restart.

### New
- `toolroll update` no longer pauses or waits for running builds. Running agents keep working in their own processes
  while Toolroll switches versions, and the new version picks them up. Choose **Update now** (a short restart),
  **Update when idle** (switches as soon as nothing is running; new work is never paused) or a time, with `--now`,
  `--when-idle` and `--at`. `toolroll update --status` shows the expected restart time and how many agents carry over.
- The update is available to the console and apps through the engine API (`/engine/update`), with live progress.

### Fixed
- An update that fails its health check restores the previous version and checks that it is healthy.
- On Linux, an existing install's service keeps running agents alive through an update.

## 0.9.147 — 2026-12-07

Planners start again, and pull requests check in about half the time.

### Fixed
- Planning works again on projects with many saved checkouts: the agent's sandbox settings travel in a private file
  instead of the command line, which had grown past the system limit ("spawn E2BIG"). The sandbox rules are unchanged.

### Changed
- An automatic review sends a result back at most twice, and only for problems that definitely need a fix before
  shipping; rarer edge cases become follow-up tasks instead of another full rebuild.
- The password-check tripwire numbers each place by name, so an unrelated new function no longer renumbers the rest.

## 0.9.146 — 2026-12-07

Restarts no longer drop work: builds stopped by a worker restart pick up where they left off.

### New
- Work stopped by a worker restart or update resumes on its own after the restart, instead of waiting as "stopped
  unexpectedly" for you to retry it.
- Live updates reach the phone and the terminal app from the console's one room stream; they fall back to slow reads
  only while the stream is down.

### Changed
- New plan and build checkouts start from the current trusted main on the remote, not from the project's local main,
  so a merged release is the base right away. Your own checkout and local main are never written.
- Results still waiting for their automatic review show as "Waiting for review", not "Needs you".

### Fixed
- Phone release approval, lead-approved plans and the chat turn limit: review follow-ups from 0.9.145.

0.9.145 was not published; its changes, listed below, ship in this release.

## 0.9.145 — 2026-12-06

Restarts get going in about a minute, the lead approves routine plans for you, and the iPhone catches up with the web.

### New
- In Fast mode the lead approves routine build plans for you ("Approved by your lead for you"); releases, protected
  paths and outside text still wait for you. Settings → Project → Build plans.
- Phone results show their screenshots and check output, and review drafts survive a restart. (docs/companion-app.md)
- Usage: real API spend, OpenRouter credit and limit forecasts on Settings → Spend.

### Changed
- A worker restart dispatches its first agent within about a minute; landed-work and checkout cleanup run afterwards in
  the background, and an unchanged remote costs one git command.
- The iPhone opens straight to your work; Face ID is asked only when you approve something.
- Subscription chats have no daily turn limit by default; a limit you set is kept. Settings → Chat.

### Fixed
- Releases can be approved from the iPhone: **Approve release** takes a passkey tap bound to the exact card shown, not a
  changed-plan loop. Older iPhone apps say **Approve this release on your Mac**. (docs/companion-app.md)
- Tool sign-in renewals: reconnecting during a renewal is what's saved, late tokens are revoked, keychain saves no
  longer block.
- Settings and Spend load with 6 critical requests again; milestone progress is a section, not a nested card.

## 0.9.144 — 2026-12-06

### Fixed
- Builds no longer sit "running" with no agent when a connected tool's sign-in renewal hangs. Each renewal now has a deadline; a build waits at most 20 seconds for a tool's sign-in, then starts without that tool and says why on the run. A build that stopped waiting gives up its place, an answer that arrives too late saves nothing over your sign-in, and a token minted too late is revoked at once. (#562)

## 0.9.143 — 2026-12-06

The worker stops being killed mid-build, routing picks a runnable agent every time, and plan-ready notifications open a decision card.

**Fixed**
- The worker no longer freezes while measuring and slimming kept checkouts, so its supervisor stops killing it (and every
  running build with it).
- Routing never discards a valid alternate agent; a phase borrows another's candidates only when it has none of its own.
- Fenced checks pass inside a build's own quick check (the nested sandbox no longer blocks the tools it needs), and a
  file created later in an allowed folder stays unreadable to the agent.

**New**
- Tapping a "plan ready" notification opens a decision card: approve, or plan it differently, right there; approving is
  off while the plan has unsaved edits.
- The lead notices stalls by itself: crew updates are on by default for a first-time owner and carried across chats.

**Changed**
- Faster builder, storage-sweep and telegram-lead slow tests.

## 0.9.142 — 2026-12-06

Updates finish on their own, finished builds are never thrown away, and Work and Settings load lighter.

**Fixed**
- `toolroll update` no longer refuses in a loop when the console didn't release the coding workspace: the update now
  records every process under the service, the console included.
- A finished build is no longer failed as "moved to another branch" when one branch read comes back empty.
- The Mac app files a "Just code" task instead of silently doing nothing.
- `toolroll task regate` queues the review it promises, and only for the exact commit it checked.

**Changed**
- Work and its board load their own code only, and Settings → Models shows each role's current choice first with the
  rest of the menus on "More agents": all three pages are back under their speed budgets.
- The automatic reviewer files its non-blocking findings on a revision as one follow-up task instead of another round.
- Gemini CLI 0.60 is refused with the exact downgrade command (0.57.x stays the attested range).
- Small fixes: the phone budget-alert link, code-map admission, task help and stale records.

## 0.9.141 — 2026-12-06

The Result tab and the engine views read each fact once per request again.

**Fixed**
- The Result tab runs about half the database reads it did since 0.9.135 (1,011 → 524 per load in the wire world),
  and the step cards, result files, live session and thread views are back under their read budgets.

## 0.9.140 — 2026-12-06

No spawned helper can hold a chat thread or flow hostage, and reviews send work back only for what matters.

**Fixed**
- Chat threads, flows, onboarding, evals, the iOS canvas capture, the Linux sandbox launch and the controller no
  longer wait forever on output that something a finished command started still holds; the controller's last log
  line is kept.

**Changed**
- The automatic reviewer sends work back only for a security hole, a skipped approval or check, data loss, a crash,
  or a broken normal path; rare races and weak tests are follow-ups, not send-backs.

## 0.9.139 — 2026-12-06

Toolroll's worker never stalls behind a command that already finished.

**Fixed**
- Tasks could stop for hours with nothing running: a finished git command whose helper still held its output kept
  the repository's checkout lock forever. Every command runner now closes held output 10 s after the command exits
  (and says so in its result), and the check of other apps' data always settles.
- Faster CI for maintainers: Rust builds reuse caches, types are checked once per run, Playwright's browser is
  cached.

## 0.9.138 — 2026-12-05

Reviews start the moment a build is saved.

**Fixed**
- Automatic reviews waited until the first build lane finished its own build, so results sat "review pending" for
  half an hour. Reviews, handoffs and decisions now run on their own beat with two review slots, and publishing on
  another, so a long build or a slow push holds none of them.

## 0.9.137 — 2026-12-05

Gemini (Antigravity) passes its agent check, so it can build.

**Fixed**
- Gemini's check failed "no command the agent started was seen alive": Toolroll looked for a process named `agy`,
  but Homebrew's `agy` wrapper hands off to `antigravity`. Toolroll now follows wrapper scripts like it.

## 0.9.136 — 2026-12-04

Updating from 0.9.134 works again.

**Fixed**
- 0.9.135 refused to open a database that 0.9.134 had upgraded ("the acp_check_request table has an unknown shape").
  The update stopped before switching and changed nothing; 0.9.136 upgrades it, keeping every row.

## 0.9.135 — 2026-12-04

Fast mode: on your own Mac, Toolroll never asks for a password or a terminal command. Gemini Neon, Claude and Codex
work as one team, approvals become a one-tap decision card on your iPhone, and a failed check is fixed in the same
agent session.

### New
- Fast mode (Settings → General): no password for you on this Mac or over Tailscale for everyday and setup acts.
  It's only for the install's owner and turns itself off if anyone else gets access. Choose Secure to restrict it.
- In Fast mode agents get full access, including your GitHub sign-in, like T3 Code and Orca. A task's checkout isn't a
  security sandbox; Toolroll's own approve and release stay out of builds' reach.
- Team preset (Settings → Models): Claude Opus plans → Gemini Neon builds → Codex reviews, across every task size.
- Approvals are a decision card on the iPhone: the question, the plan in three lines, who builds and reviews, a risk
  chart, Approve and build (recommended), Plan it differently, Decline, a note, and the next waiting task.
- Repair continues the build's own session (Gemini through Antigravity resumes it), so the next pass keeps its context.
- Release: approve with one passkey tap on your iPhone (the console sends it). Start release has a button.
- Land works from the phone and console with no terminal: a clean checked-out branch updates in place; a busy one
  offers Land when clean or Open PR.

### Changed
- Automatic review is on by default when you've chosen a reviewer. Turn it off with `toolroll review off` or in
  Settings.
- Waiting tasks follow the project's agents after you change them; you approve them again.
- Settings → Models lists every agent, including Gemini (Antigravity), Pi and the ACP agents, with their own models.
  Switching the builder brings repair along.
- New tasks plan first when you've chosen a planner.
- `toolroll task add` takes `--goal`, `--plan` and `--just-code`; the Mac app's remote filing keeps your choice.

### Fixed
- Gemini (Antigravity) passes Check agent on a Mac and shows signed in from a passing check.
- Gemini usage counts toward routing by remaining headroom.
- Low plan headroom no longer swaps the planner or reviewer you approved.
- Publishing a release now starts the signed Mac app build (it waits for Apple signing secrets).

### Action needed
- Mac app and Toolroll update together: an older Toolroll doesn't know the Mac app's new `--just-code` filing flag.

## 0.9.134 — 2026-12-03

Every agent can chat and build: Claude, Codex, Gemini, OpenRouter, Pi, OpenCode and the other ACP agents. Claude Code
plug-ins install in one step, and agents get better input and lose less finished work.

### New
- Every agent chats and builds tasks with the same shared tools and skills, OpenRouter included. Pick any installed
  agent in a Direct Chat or for a task; agents that aren't ready say why and what to do.
- Plug-ins (Settings → Plug-ins, or `toolroll plugin install <github-url|folder>`): install Claude Code plug-ins and
  skill repos. Skills only for now; hooks, subagents and tool servers are listed and never run.
- Gemini usage: Antigravity's 5-hour and weekly limits show beside Claude and Codex, and steer routing.
- Send back keeps context: the agent gets its earlier report, the approved plan, the base commit and your screenshots.
  On your own tasks, Send back builds again right away (same terms only).
- The terminal app shows the agent's decisions, assumptions, not-done and risks; F6 runs checks.

### Changed
- Build briefs keep plans, goals and check logs line by line, and name the project's check command and level.
- Claude builds see the repository's AGENTS.md when it has no CLAUDE.md.
- `task accept` works without a password on your own laptop, like the rest of the terminal.

### Fixed
- Long failing test output no longer silently stops automatic repair; the task page offers Start repair.
- A slightly malformed handoff no longer throws away finished work; the agent gets a chance to fix it.
- Terminal app: Enter confirms Stop, stray keys don't drop an open approval, Accept no longer fails, and `w` opens
  the task signed in.
- Merge shows its password field (or how to set one) instead of a dead end when no password is set.
- No more macOS password prompts from reading the computer's name.
- Failed tasks name what actually went wrong, not always "A requirement was missed".

## 0.9.133 — 2026-12-01

A leaner, faster Toolroll: every decision in one sortable list, a live view of every agent, a shared browser that signs
in with 1Password without showing agents your passwords, and much more you can do from an iPhone, iPad or Mac.

### New
- Needs you: sort Newest first or Oldest first on the web, Mac, iPhone and iPad. Every waiting decision is listed.
- Agents → Live: watch each agent's changes as they happen, open its inspector beside the grid, and see its subagents.
  On the Mac: the Live Fleet grid (⇧⌘L) with hover previews.
- Shared browser (Agents → Live, and on the Mac): one Chrome you and your agents share; take it over from your phone.
  1Password fills sign-ins into real login fields (once you've set a password); agents only ever see masked values.
- Settings → Standing directions: plain-language rules that every lead chat, plan, build and review follows, for all
  projects or one. The lead can draft one for you; it waits, turned off, until you turn it on.
- Lead chat: take a message back within 60 seconds, attach files on the web and Mac, and dictate on the Mac and iPhone.
- Mac: a floating card and lead overlay (⌃⇧O) to decide without switching windows; put a card off with Later.
- First run finds the coding agents you already have installed and signed in, in the terminal, the console and the Mac.
- New agents: Grok Build, GitHub Copilot, Kiro, Amp and Factory Droid; the Grok Bot MCP server is in the tool catalog.
- iPhone notifications through Apple push: held while you're at your Mac, withdrawn once answered elsewhere. Needs an
  APNs key in `~/.toolroll/apns.json`.
- iPhone lead chat: confirm or dismiss the lead's cards; approve, accept or resume straight from a card, checked
  against your Mac's own terms first. Attach photos, files and PDFs; photo location and metadata are stripped.
- iPhone: answer questions, release a hold, plan again, retry, steer and stop a running task, or file a new one (also
  from a GitHub issue or pull request). Nothing is built until you approve its plan.
- iPhone diffs: syntax colours, word-level changes, a file list, and line comments you send back as one revise.
- iPhone widgets, Lock Screen and Dynamic Island show what needs you and what's running. Siri and Shortcuts: "What
  needs me?" and "Ask the lead". Titles stay off the Lock Screen unless you turn them on.
- Approvals on the phone: be asked every time, or once and then stay unlocked for 15 min, 1 hour or 8 hours
  (Settings → Phone). Phones paired before keep how they work today.
- iPad: sidebar and detail layout, keyboard shortcuts (⌘N, ⌘K, ⌘↵), and drag files into the lead chat.
- Several Macs: pair up to 8, switch between them, and see what needs you on all of them; each Mac's data stays its own.
- Canvas from the phone: pin canvases and capture your Mac's screen from an iPhone or iPad.

### Changed
- Console pages show at once: about 0.3 s on a recent phone and about 0.6 s on a slow one, first visit included.
  The Result tab loads each file's diff when you open it.
- The installed package is about 20% smaller, and Toolroll's own code is far smaller, with the same features.
- The lead reuses its cached prompt between steps, so each reply costs fewer tokens; memory notes use a smaller model.
- When a plan's quota runs low, routine work steps down to a cheaper model. A model you picked always wins.
- Builds no longer stop at a fixed turn limit, and commit subjects are no longer cut short.
- While a release check runs on this Mac, other builds wait their turn, so the check isn't slowed into failure.
- A deploy waits for chat answers to finish, and for a slow but healthy restart, instead of stopping.
- A release whose command was interrupted is picked up again by your console when that's safe.
- Mac: Demo mode no longer starts on its own.

### Fixed
- Toolroll no longer triggers macOS password prompts when it reads this Mac's Tailscale name.
- A deploy no longer stops with "console does not answer" when only this Mac's Tailscale name lookup dropped.
- A builder that restarts tells you once it's back ("restarted automatically"), not before.
- A failed task's page leads with Retry, as every other screen does.

### Action needed
- On Toolroll 0.9.130 or older? Install 0.9.131 and open it once (`npm i -g toolroll@0.9.131`), then update to this
  release. This release won't open older databases. On 0.9.131 there's nothing to do.

## 0.9.131 — 2026-11-29

Toolroll keeps itself running: builders and releases recover on their own, and every console page answers in tens of
milliseconds while builds run.

### Changed
- Pages answer fast under load: Home, Work, Agents, Settings and Projects about 10 ms on the server, Chat about 30 ms,
  even while builds write to the database (they were ~0.5 s).
- Builders recover by themselves after the database was busy or a worker stalled; status says "This project's builder
  stopped; Toolroll is restarting it" instead of showing a free builder that isn't there. `toolroll doctor` lists them.
- A release now sees itself through: it waits out its own Git lock, GitHub outages and npm/Homebrew catching up, and
  picks up where it stopped (within a 6-hour budget). `--new` puts the earlier attempt away instead of leaving it queued.
- A CI failure caused by GitHub's own runner before any test ran is rerun once, automatically; test failures never are.
- Faster database reads: a larger cache, temporary data in memory, reused queries and better indexes (schema v190).

### Fixed
- A builder renewing its hold a few seconds late is no longer treated as having lost the project.
- A worker that couldn't finish shutting down no longer sits idle forever; it exits once its builds are proved stopped.
- A release on the main road no longer fails after merge because GitHub forgot the pull request.

## 0.9.130 — 2026-11-29

Talk to the lead from your iPhone, see your Canvas there, pair and turn on approvals in one go, and a faster console.

### New

- **Lead tab on iPhone**: talk to the lead from your phone, in your main conversation or a task's own thread (Ask Lead on a task). Replies stream in as they're written; what you type while your Mac is out of reach is kept as a draft and only sends when you tap Send. A message from the phone can never approve anything on its own. Needs the Mac's chat on a Claude or Codex membership.
- **Finish work from your iPhone**: open the pull request, land a result on your branch, or undo a landing, each confirmed with your passkey and showing exactly where it goes. Merging a pull request stays on your Mac for now ("Merge it on your Mac").
- **Canvas on iPhone** (Work → Canvas): each project's Web and App · iPhone screens with their capture time, an out-of-date badge, full-screen zoom, light and dark, and pins linked to their tasks. View only for now.

### Changed

- **Pair and turn on approvals in one go**: confirming the pairing code on your Mac also opens passkey setup for that phone, and the phone goes straight to Turn on approvals. A paired phone without a passkey says so instead of showing approve buttons that would fail.
- **Faster console**: the app's script and styles are cached and compressed, so a repeat visit downloads almost nothing (Home about 2.0 s → 0.9 s, Settings 1.8 s → 0.6 s on a phone), and pages no longer re-download the whole work list just to update the Needs you count.
- **Lighter backups**: the continuous backup copies only when something changed (a quick check on each copy, a full check at least daily) instead of copying and fully checking the whole database every 5 minutes. Settings → Backups says which check each copy passed.
- **Old progress notifications are cleared**: progress pings for finished tasks and undeliverable old receipts are removed after 30 days, so the database stops growing from them.
- **Version drift is shown**: when the background service runs a different build from `toolroll`, the update preview, `toolroll status` and the console (Settings → Updates, General → Version) say which is newer and to run `toolroll update --yes`.

### Fixed

- **Fewer dropped requests behind a proxy**: the console keeps idle connections open longer than Tailscale serve or a reverse proxy does, so a reused connection is never reset.
- **`toolroll update` updates the background service too**: a launchd service still running an older build is drained, pointed at the new build and restarted, instead of refusing "Stop it first" or leaving it behind.
- **Already up to date, service behind**: `toolroll update --yes` reinstalls the current release and points the service at it.

## 0.9.129 — 2026-11-28

The Toolroll iPhone app: see what needs you, read plans and changes, and approve with a passkey, from anywhere.

### New

- **Pair an iPhone** (Settings → Phone): scan a one-time QR code and confirm the six-character code on both screens, then read your Work inbox, plans, diffs and live output on the phone.
- **Direct first, encrypted relay when away**: the phone connects straight to this Mac on Wi-Fi or Tailscale, and from anywhere else through `relay.toolroll.dev`, which is end-to-end encrypted and never sees what they send.
- **Approve from your phone with a passkey**: approve plans and accept results in the app, each confirmed with a passkey and checked on this Mac (Settings → Phone → Passkey approvals).
- **Passkey prompt** (Settings → Phone, operators only): ask for every approval, or once per 15 minutes or per hour; opening the app with your passkey unlocks routine approvals for that window. Shipping, landing, protected work and exceptions always ask, and every change is recorded.
- **Manage paired phones**: rename or remove a phone in Settings → Phone; changing your Toolroll password or restoring a backup retires paired phones.
- **Canvas: App · iPhone** (Mac app → Canvas): the iPhone app's real screens, light and dark, beside your web screens; Recapture asks before its first run in each project.

### Fixed

- **Canvas** finds projects in `~/Developer`, files option pins once, links each pin to the task it created, and no longer re-renders every web tile after an iOS edit.

## 0.9.128 — 2026-11-27

Sharper UI craft across Work, diffs, Settings, Flows, and Spend, plus focused `toolroll task --help`.

### Changed

- **Work status pills use semantic colors and steady columns**: `Failed`, `Blocked`, and `Stopped` wear vermilion pills, `Ready` wears green, and `Plan`, `Flow`, and `On hold` wear subtle ink-dot pills; row actions sit in a fixed column so project and age line up vertically down the list.
- **Desktop diff view widens to 960px** on wide screens so code hunks stop wrapping prematurely.
- **Flows fit the whole board on load** instead of clipping the rightmost zones.
- **Mobile filter bar fades cleanly at the right edge** to show horizontal scrollability.
- **Skills & Models wording and spacing**: detected local tool folders shorten your home directory to `~`, Global Skill Library controls have consistent spacing, `Review changes` stays outline until a preset is selected, and Recent work reads "Set to sonnet (latest) · actual model not reported".
- **`toolroll task --help`** now prints a focused 15-line task reference instead of the full 435-line command list (`toolroll internals` keeps everything else).

### Fixed

- **Dropdown selects** no longer draw an overlapping double arrow or push text toward the top border.
- **Blocked plan steps** in a live build show a 2px vermilion ring again instead of blending into plain text.
- **Spend monthly limits on macOS** canonicalize symlinked project paths (`/var` vs `/private/var`), preventing duplicate project rows, and floor chart bars at $1 so sub-cent spend reads as a small sliver instead of a full-width bar.

## 0.9.127 — 2026-11-26

Two tasks built from the same main can both land; a thread's leftover edits are saved; accepted work reads accepted.

### Changed

- **Send back brings work behind main up to date**: Toolroll merges the current main into the new attempt before
  the agent starts, so it can land. If main conflicts, the task page and `task land` say to merge it by hand.
- **The workbench offers Send back (r)** on accepted work that is behind main.
- **Accepted work reads accepted**: "Can I merge?" agrees with Land, "No check is set" is a note rather than a
  blocker, and Looks right / Not right go away once you've accepted it.
- **Landed work shows "Landed on main (sha)"** in the workbench list and detail, `task list`, and first in `task
  show`. Pressing B on it says it's already landed.
- **Attempts count the same everywhere**: the third build of a task is "attempt 3" in the workbench and on the web.
- **Checks read "out of date"** when the check command changed after a failed run.

### Fixed

- **Saving a thread after it ends keeps edits its agent left uncommitted**, and ending a thread says when it left
  some. "Already saved" now appears only when nothing new is left.
- **An ended thread's transcript** shows the replies and work steps you saw live.
- **A new thread's Diff tab** no longer shows the previously selected task's diff.
- **The approval card for a send back** shows the note you typed.
- **`toolroll verify set`** with no password says to run `toolroll password set` first, without prompting.
- **`toolroll update` offline** says it couldn't reach the release server and that nothing changed.
- **`toolroll open --web`** with no working browser says what to do next.
- **The workbench** leaves the screen on a fresh line, and a refusal too long for the status line opens in full.

## 0.9.126 — 2026-11-26

Toolroll starts on more machines and says exactly what to fix when it can't; finished work reads finished everywhere.

### New

- **Run checks again from the workbench** (in the palette) on accepted work whose checks are out of date or failed.
- **One check at the first start** lists everything that would stop Toolroll (sandbox tools, a sandbox that can't
  start, git version, process start times), each with its fix, before anything is created.

### Changed

- **Landed work says "Landed on main (sha)"** at the top of the task page, in `task show` and in the CLI, and no longer
  asks "Can I merge?" or offers Send back. "Behind main" is gone from landed work.
- **Checks out of date** (the check command changed) show as out of date, not failed or unreadable, in the task list,
  the workbench and the task page; the web keeps Run checks on the top card after a failed re-check.
- **Install lines use this machine's package manager** (apt, dnf, zypper, pacman, apk), with `sudo` only when needed.
- **When the sandbox can't start** (Docker, devcontainers), Toolroll says the cause only when it can see it, with the
  options and what each one weakens.

### Fixed

- **Linux installs with a group-writable folder** (Ubuntu/Fedora with nvm or a user npm folder) get the exact repair
  for each path instead of a password-only start; untrusted system programs are named with a real reinstall command.
- **Fedora, minimal Debian and Alpine** no longer need `ps` to start.
- **Servers and SSH sessions** no longer crash for want of a browser: Toolroll shows the address; a browser you chose
  still opens.
- **Running `toolroll` without a terminal** no longer creates a password install behind your back.
- **The workbench diff** shows the new revision's changes once it's ready; a Direct Chat whose changes couldn't be read
  says so instead of "No changes".
- **`toolroll update` with no database** says so before doing anything.

### Action needed

- Native Windows isn't supported: use WSL 2. 32-bit Linux isn't supported.

## 0.9.125 — 2026-11-26

Everything in 0.9.124, which was tagged but never reached npm.

## 0.9.124 — 2026-11-26

Thread commits stop carrying your computer's name, Skills is in Settings, and saving a Direct Chat tells you how to
bring it in.

### Changed

- **Skills is in Settings → Agents and models** for everyone: "Skills for <project>", one status per skill, and an
  import that can't reach GitHub says so and keeps the address you typed.
- **Saving a Direct Chat as a branch** shows the exact `git merge` to bring it in; the button is "Save the branch".
- **Turning threads on from the workbench** keeps the message you typed and gives a command that explains its options.
- **Settings → Passwordless** lists exactly which acts still ask for a password.

### Fixed

- **Commits an agent makes in a thread or Direct Chat** use your project's git name and email (or a neutral Toolroll
  one), never your computer's account or host name. Commits made before this keep theirs.
- **A thread's Diff** no longer offers Accept and Send back for a task; it offers Save as branch.
- **Reloading a page after Ship, Save or Land** shows what happened instead of "Not found", and never does it again.

## 0.9.123 — 2026-11-26

Accepted work stays accepted, every command Toolroll gives you can be copied whole, and Toolroll stays quiet while
nothing runs.

### Changed

- **Accepted work stays accepted** when its checks run again, in the task list, the browser and the workbench; a
  failed re-check shows next to it and blocks Land with the reason.
- **Commands you need to run open in a sheet** in the workbench (Land, Save as branch, a Ship that can't open a pull
  request): the whole command on its own line, and `c` copies it exactly.
- **Plan-limit checks run only while an agent is working** (or for ten minutes after you open Spend), never while
  tasks just wait.
- **`toolroll task new` with a password set** asks for it, shows the terms, then builds; a wrong password files
  nothing.
- **Landing from a shell on an install without a password** says to land from the workbench (B) or the task page.

### Fixed

- **After you revert landed work yourself**, the task says "Landed on main (abc1234) · a later commit reverted it"
  instead of "On main".
- **The page after Land** shows the task's current version; **ending a thread** offers Save as branch where Ship
  can't work.

## 0.9.122 — 2026-11-26

Share one pinned skill library across every project and agent, approve releases on one clear screen, and enjoy a cleaner Mac titlebar.

### New

- **Global Skill Library:** add skills or import a pinned GitHub skill bundle (including 59+ skill packs) once in **Settings → Skills**, shared across all projects by default with whole-library or per-skill project opt-out.
- **Automatic skill bundle updates & rollback:** daily checks apply clean updates automatically, hold suspicious changes for review with reasons, and offer one-step rollback without touching your manual skills.
- **Also install on this computer:** mirror enabled global skills into your detected local Claude Code, Codex, and Gemini CLI folders in **Settings → Skills** without overwriting your own skills.
- **Unified skills across every agent:** tasks, coding sessions, Direct Chat (Claude, Codex, Gemini), Flexible threads, live terminals, and the lead all receive the same pinned skill set.

### Changed

- **One-screen release sheet:** `/t/<id>/release` now shows a compact summary card with optional disclosure sections instead of two pages of boilerplate.
- **Solo-owner skill library management:** solo installs can manage the global skill library, bundles, project opt-outs, and local sync without a password prompt.

### Fixed

- **Mac app titlebar alignment:** the top bar now sits cleanly on a single line beside the macOS window controls.
- **Workbench help layout:** `T`/`S` keys fit on one row with shorter Land labels.
- **Skill sandbox hardening:** custom evidence roots are denied across all launch kinds, and exact skill file digests and ancestor folders are re-verified at spawn time.
- **`toolroll update` on checkout-deployed planes:** updating a plane originally deployed from a local checkout now works cleanly.

## 0.9.121 — 2026-11-26

Share one pinned skill library across every project and agent, approve releases on one clear screen, and enjoy a cleaner Mac titlebar.

### New

- **Global Skill Library:** add skills or import a pinned GitHub skill bundle (including 59+ skill packs) once in **Settings → Skills**, shared across all projects by default with whole-library or per-skill project opt-out.
- **Automatic skill bundle updates & rollback:** daily checks apply clean updates automatically, hold suspicious changes for review with reasons, and offer one-step rollback without touching your manual skills.
- **Also install on this computer:** mirror enabled global skills into your detected local Claude Code, Codex, and Gemini CLI folders in **Settings → Skills** without overwriting your own skills.
- **Unified skills across every agent:** tasks, coding sessions, Direct Chat (Claude, Codex, Gemini), Flexible threads, live terminals, and the lead all receive the same pinned skill set.

### Changed

- **One-screen release sheet:** `/t/<id>/release` now shows a compact summary card with optional disclosure sections instead of two pages of boilerplate.
- **Solo-owner skill library management:** solo installs can manage the global skill library, bundles, project opt-outs, and local sync without a password prompt.

### Fixed

- **Mac app titlebar alignment:** the top bar now sits cleanly on a single line beside the macOS window controls.
- **Workbench help layout:** `T`/`S` keys fit on one row with shorter Land labels.
- **Skill sandbox hardening:** custom evidence roots are denied across all launch kinds, and exact skill file digests and ancestor folders are re-verified at spawn time.
- **`toolroll update` on checkout-deployed planes:** updating a plane originally deployed from a local checkout now works cleanly.

## 0.9.120 — 2026-11-25

Landing puts exactly the change you reviewed on your branch, thread work can reach a local project, and Toolroll
stops spending plan usage while it sits idle.

### New

- **Save a thread's work as a branch** in your project: `S` on a thread in the workbench, **Save as branch** in the
  browser, or `toolroll thread save <id>`. It works after the thread ends and shows the `git merge` to run.
- **Land from the workbench:** **B** on a finished task (and "Land" in the palette). `task land` is listed in
  `toolroll task --help`, and accepting a task says how to land it.
- **Reply to a Direct Chat** from its page in the browser.

### Changed

- **Land puts one commit on your branch:** exactly the files that were checked, never the attempts you sent back.
  With the branch checked out in your project folder, Toolroll never touches it: it gives you one `git merge` to run.
- **A sent-back revision shows its whole change since main,** not only what changed since the rejected attempt.
- **No plan-usage checks while Toolroll is idle:** it reads plan limits only while work runs, or for a few minutes
  after you open Spend.
- **Build again right away** is offered wherever Approve would work with an empty password field.
- **Run checks** works from the browser session `toolroll` opens on a solo install, for the check command you approved.

### Fixed

- **Running checks again no longer reopens accepted work;** a failing re-check blocks Land and says why.
- **"Looks right" accepts a passed result** in the browser without asking for a reason.
- **The task page says "On main"** after you merge the work yourself, and Undo still works.
- **A thread's Diff refreshes when a turn ends** and says when the agent has edits it hasn't committed.
- **Settings shows signed-in sessions,** not "devices", and the README's links work from npm.

## 0.9.119 — 2026-11-25

Thread agents remember the conversation, accepted work can land on your branch, and releases stop re-running the
whole test suite.

### New

- **Threads remember the conversation.** Each reply's agent gets your earlier messages and its earlier answers, so a
  follow-up builds on what was said. Your messages show in the transcript, in the terminal and the browser.
- **A Diff for threads:** Tab on a thread in the workbench, or Open on Agents → Live in the browser.
- **Land a task on your branch:** `toolroll task land <id>`, or **Land it** on the task page, shows what lands where
  first; **Undo** reverts it with a new commit. When your project folder has the branch checked out, it gives you the
  exact `git merge --ff-only` command to run there instead.
- **Direct Chat pages:** `/direct-chats` lists your chats; each shows its turns, its changes and Ship.
- **Send back and build again right away**, on the same terms, from the result page.
- **Releasing Toolroll from main:** `toolroll release prepare <version>`, merge it, then `toolroll release <version>`
  checks a copy of your database in a sealed sandbox in minutes instead of re-running every test.

### Changed

- **Accepted work stays accepted** when you change the check command; releases and pull requests still wait for fresh
  checks.
- **Accept asks for a reason only for an exception;** after "Looks right" it just accepts.
- **The workbench key bar shows a thread's own keys,** and an ended thread says **T** starts a new one.

### Fixed

- **`verify set --repo .`** saves the project, not ".".
- **Settings → Checks and Pull requests** open your project (or a picker) instead of "No such project".
- **Task ids work with or without `task-`,** and the README's links work from the installed package.
- **Quitting after a failed hand-over** no longer says "stopped" while a second Toolroll keeps running.

## 0.9.118 — 2026-11-25

Agents can read the project skills they are told about.

### Fixed

- **Project skills reach the agent.** Planner, builder, scout and coding-terminal agents were told about a project's
  skills but couldn't open them inside their sandbox. Each now gets exactly its own skill files, read-only, checked
  against what Toolroll prepared; a file changed in between stops the launch instead of opening anything else.

## 0.9.117 — 2026-11-25

Interactive agent threads keep working reply after reply, Direct Chat arrives, and agents get tighter fences.

### New

- **Direct Chat:** chat with Claude, Codex or Gemini in an isolated copy of your project, see each turn's diff, and
  Ship what you reviewed. It runs inside the same sandbox and network rules as a build.
- **The Toolroll Mac app (preview), built from source:** `cd mac && ./build-app.sh`. It finds or starts your local
  Toolroll, and approvals use Touch ID or your password.

### Changed

- **Ship says what it needs before you press anything,** and commits exactly the files you previewed: a file
  changed after the preview, even made executable, stops the Ship.
- **Changing a task's model keeps your approval only when the project's tools are unchanged;** otherwise it asks again.
- **An agent's network request shows exactly what it would change** and applies only that, to your settings as they
  are when you approve.
- **Esc leaves the Diff tab,** and accepting or sending back a result takes you out of it.

### Fixed

- **Replying to a thread works every time.** A reply after a finished turn no longer stops its own new agent.
- **Typed text no longer runs as workbench keys,** a reply sent twice runs once, and turning threads off stops only
  the agents that were running.
- **Codex builds keep their own conversation history,** never another task's or yours.
- **Codex and OpenRouter builds follow your project's network settings on a Mac,** including **Allow this Mac's
  local services**.
- **Restoring a backup retires its chat-app connections and pairing codes;** pair your chat apps again after.

### Action needed

- **Codex:** if a build says its sign-in expired, run `codex login` once.
- **Direct Chat** uses each agent's own sign-in (`claude`, `codex`), not API keys set on the Toolroll server.


## 0.9.116 — 2026-11-19

Clearer recovery for threads and AI teammates, with consistent light and dark colours.

### New

- **Optional Codex backup for AI teammates.** Set its model in the teammate's Settings. Your ChatGPT sign-in
  can answer when Claude hits its limit or isn't installed; existing tool approvals and daily limits remain.

### Changed

- **Flow colours follow your theme.** The colour picker uses the standard controls and marks the selected colour.
- **Quieter surfaces.** Chat, workspace panels and overlays use the shared shadow and dimming styles.

### Fixed

- **Thread connection errors explain the next step.** Review changes, then reply to retry. An uncertain outcome
  still says so; retrying is always your choice.

## 0.9.115 — 2026-11-18

Interactive agent threads (beta) get their everyday loop, a failed plan is no longer a dead end, and every screen
uses the same status words.

### New

- **Reply, Stop, End and Ship a thread** in the workbench (`s`, `x`, `X`, `a`), or with `toolroll thread`. Agents →
  Live in the browser lists your threads. A reply after a stop starts a fresh agent, and the reply box says so.
- **Ship a thread's work.** You read the full terms first; the merge happens only once its check passes on that
  exact commit. On a laptop install with no password one key ships; with a password, `toolroll thread ship` asks.
- **Plan again.** When a plan doesn't pass its checks, the task says why (for example "plan must start with
  ## Approach") and what the agent said, and `r` or **Plan again** has the planner try again.
- **`p` asks for a plan** on a task you filed from the command line.

### Changed

- **One set of status words everywhere:** Ready (open the result) before you accept, Complete after. A newly
  finished thread turn waits in Needs you with an unread dot until you look at it, then moves to Recent.
- **Retry words say what is true:** "Retry due; waiting to start", **Pause task** for work that hasn't run yet, and
  **Stop retrying** only for real retries.
- **A release waiting on CI says Waiting** (for example "Waiting for PR checks"); only its approval says Needs you.
  With checks off, a task reads "Checks deferred to release" until a release check passes on it.
- **Turning threads off, removing your sign-in or showing its status** needs no password on a solo install, and
  prompts offer your name.

### Fixed

- **Removing a sign-in, changing a password or removing an account** stops that person's running thread turns,
  including from another window, with Toolroll's own words instead of a raw API error.
- **The workbench acts on the version you're looking at;** an old dialog refuses rather than act on a newer one.
- **Open build shell no longer drops the first keys** you type while it opens.
- **The `w` link can finish thread setup:** the password you type into its form counts.
- **`toolroll password set` no longer stops Toolroll;** the workbench asks to open again.

## 0.9.114 — 2026-11-17

Interactive agent threads (beta) now run on each person's own Claude sign-in.

### New

- **Your Claude sign-in for threads.** Settings → General, or `toolroll config set flexible-sign-in`: paste a Claude
  setup-token and confirm with your password. Toolroll checks it with a free token count and says what it found.
- **Each person uses their own.** A thread always runs on the sign-in of the person who started it, never someone
  else's. Operators can remove a person's sign-in on People but never see or set it.

### Changed

- **Turning on threads walks you through it in order:** threads on, then your sign-in, then the project's terms. The
  workbench and the Agents page point to the next step.
- **When Claude can't be used, the thread says why and stops** (no sign-in, a refused sign-in, threads turned off)
  instead of retrying silently or suggesting `/login`.

### Fixed

- **Removing a sign-in, a password reset or a removed account** stops that person's running threads
  at once, mid-answer too.
- **Saving a sign-in in the terminal always asks for your password,** even when a login is remembered on the computer.

## 0.9.113 — 2026-11-17

The terminal workbench for people coming from herdr: a clear first screen, a build shell that can't take your keys by
mistake, approving a sent-back plan without leaving the terminal, and interactive agent threads as a beta switch.

### New

- **Interactive agent threads (beta).** Settings → General, or `toolroll config set flexible on` (your password).
  Off by default; Claude Code only for now; `T` starts a thread. Turning it off stops running threads.
- **Approve a sent-back plan in the workbench.** After you send a result back, press `a` on the revision to read its
  terms and approve them; `w` still opens it in your browser.
- **Watch running tasks** from the command palette (`:`): every running task in its own panel.
- **Coming from herdr?** `docs/guide/from-herdr.md` maps the keys and says what differs.

### Changed

- **"Take over" is now "Open build shell"** and asks first: it opens a shell in a separate copy of the build and
  never controls the running agent.
- **Quitting asks** whether to stop the agents or keep them running, and prints how to reopen.
- **Panel headers lead with the task,** its state and cost; long titles wrap instead of being cut.
- **`toolroll view reset` keeps your keys** and names its backup by date; nothing is backed up when already default.
- **The README opens with the terminal loop** and a real screenshot of the workbench.

### Fixed

- **Open build shell on a task with no saved build** refuses at once; your typing can no longer reach workbench keys.
- **A sent-back task no longer closes the workbench** with "isn't what this version expects"; one task's
  unreadable steps only affect that task.
- **"Building it." clears** when a task moves on to waiting, retrying, Ready or failed.
- **The mail inbox never skips an email** when two checks overlap.
- **Threads start in a project `toolroll` added itself,** and the new-task box shows while a thread is open.
- **`tui.toml` with both `list-side` and `list_side`** reads back the same after a change (the dashed spelling wins).
- **Turning on threads without a password** tells you to set one first (`toolroll password set`), in plain words.

## 0.9.112 — 2026-11-16

A security release: keys and folder paths in an agent's output never leave Toolroll. Plus asking your agent to restyle
the workbench, and a smoother everyday terminal: full-text export, the task's situation on Live, and a jump history.

### Fixed

- **Keys ending in "-" are caught.** Google, GitLab, OpenAI, Telegram, Slack and Discord tokens before a space or at a
  line's end slipped past the privacy check, redaction and patch scanning in 0.9.111 and earlier.
- **Folder paths in what an agent said are hidden whole,** including paths after a web address, glued paths,
  `file://` and other local addresses, network shares, `$HOME`/`%USERPROFILE%` forms, and escaped or encoded paths.
- **Very long agent output can't slow the cleaning down,** and an agent's only error line is never dropped.

### New

- **Ask your agent to restyle the workbench.** In your own chat on this computer: themes, colours, density, columns,
  notifications on. Contrast and status colours are protected; keys stay yours. `toolroll view reset` undoes it.
- **Ctrl-E opens the full text** of a pane in your editor, not the cut-off screen.
- **Live shows the task's situation:** waiting to retry, on hold or failed, with what the agent said and `x` / `X`.
- **`'` remembers your last 20 jumps,** and pressing it again goes forward.

### Changed

- **Narrow windows show the list** (`b`), with your place ("2 of 5"); the top bar is the same on every screen.
- **Search covers what's on screen,** including the agent's error; unread dots mark any change you didn't see.
- **Attempts read the same everywhere:** "attempt 3 (build #4)" in the workbench, `toolroll task show` and status.
- **The guide covers the terminal workbench,** failures and retries, task sizing and upgrading.

## 0.9.111 — 2026-11-16

The terminal workbench, smoothed by five rounds of first-run testing: failures say why in the agent's own words,
and you can stop, resume, cancel and retry from the keyboard. Plus a layout pass: resize, collapse, zoom, jump to
what needs you.

### New

- **Stop, resume and cancel from the workbench.** `x` stops a task that keeps retrying and resumes it; `X` cancels.
  Each asks first and refuses if the task changed since you looked.
- **What the agent said.** When an agent fails, Live and Steps show its last lines, cleaned (no paths or keys);
  they never leave Toolroll in chat, push, email or webhooks.
- **Layout keys.** `<` `>` resize the list or a split, `=` evens them, `b` cycles the list full, slim rail or hidden,
  `z` zooms a panel; the list can sit on the right. Your view is remembered per project.
- **Jump to what needs you** with `!` and `@` (`'` jumps back), and finished tasks keep an unread dot until opened.
- **Search and edit.** `/` searches the focused pane; `Ctrl-E` opens its text in your editor, with modelines off.
- **Settings change in the workbench** (theme, density, glyphs, notifications), saved to `tui.toml`.
- **Task sizing by a quick model call is opt-in** (Settings → General). Off, nothing calls a model before you
  approve, and uncertain tasks plan first. On, the card says which model sized it.

### Changed

- **An agent that errors stops after one failure** and shows what it said; Retry starts it again. Machine
  glitches still retry on their own, with "Last build failed · reason · next try in 40s".
- **Attempts are counted per task** ("attempt 2") everywhere you read them.
- **The approval card is shorter:** your usual settings are one line, `f` shows them all.
- **A signed-out agent is never started** in the background; status says "Codex · signed out (run `codex login`)".
- **Typing in a Terminal pane stays instant** while a build streams output (was up to a second behind).

### Fixed

- **A filed task no longer disappears** from the list while it waits to retry.
- **First run** opens on "What would you like to work on?" instead of sending you to the browser.
- **A config folder path too long for the socket** is refused at once with the fix, not after 90 seconds.
- **Confirmations never take keys before they're drawn** (a tiny window could accept unseen).
- **Upgrading from the old `standing-orders` package:** the installer removes it first; the docs lead with
  `npm uninstall -g standing-orders`.

## 0.9.110 — 2026-11-15

A real terminal screen: run `toolroll` in a terminal and watch, steer, review and accept your agents' work there, in a
calmer look. Solo installs ask for less, and first runs go straight to the agent you already have.

### New

- **The terminal workbench.** Bare `toolroll` opens a native screen (Mac and Linux): your work list, the agent's
  work live, Steer / Pause / Stop, and the diff with notes, Accept and Send back.
- **Take over a build.** On a task's Terminal tab press t for a real shell in a separate copy of its latest build;
  Ctrl-] comes back and the shell keeps running.
- **Agents screen (A).** Every supported agent and what it needs: sign in through the agent's own login in a pane,
  install with npm after a confirm, and pick the agent and model for planning, building and review.
- **Command palette and layouts.** `:` lists every action; key presets, split and grid layouts, resume where you left
  off, and today's cost in the top bar.
- **Themes and `~/.config/toolroll/tui.toml`:** light, dark, high contrast or your terminal's own colours; density,
  glyphs and notifications. Works down to 16 colours and NO_COLOR.
- **Instant start.** First run finds the coding agents you have and whether each is signed in, then sends your first
  task to one you can use, or names the one sign-in command to run. It never makes a model call to check.
- **Solo and team.** A one-person install is solo: your signed-in session stands in for the password at ordinary
  steps. Settings → General shows which you are; "It's just me" switches a single-person install to solo.

### Changed

- **Approvals are shorter and exact.** One summary (goal, done when, agents, what it may touch and cost), risks under
  "Before you approve", and Approve after what it approves. Revisions lead with what changed.
- **Saving a credential always asks for your password** (provider keys, the Telegram bot token, mail and Google
  accounts), solo or team.
- **Messages that leave Toolroll never name a local folder or a key.** Chat apps, webhooks, push and email get a
  plain "An update is ready" instead and the detail stays in Toolroll.

### Fixed

- **A slow sign-in check no longer sends your first task to a plan** instead of the agent you have.

## 0.9.109 — 2026-11-14

One Work screen, pages several times faster on a busy install, a clearer first run, and what the agent decided
before you accept.

### New

- **Work is the first screen.** What needs you comes first (Decide, Review, Unblock), then Running, Queued and Done;
  pick a row and the task opens beside the list. Approve, Accept and Send back work there without a page load.
- **The agent says what it decided.** Before you accept, a result shows what the agent decided, assumed, didn't finish
  and thinks is risky, and quotes the notes you and your teammates wrote for it.
- **Settings → Computers** holds the computers that build: connect a builder, see each one, and add or retire one on
  its own password page.
- **A first task with no coding agent signed in says so.** Filing from the terminal, the shell or the browser names
  the one command to run; the welcome says the task is "Filed" until an agent picks it up.
- **The shell says what comes next** after `toolroll task add`: open `toolroll` and press p to ask for the plan.

### Changed

- **Home and Tasks are one screen.** Old Home and Tasks links open Work with the same filters; the sidebar is Work,
  Chat and Settings, with your projects and Manage projects.
- **Faster on a busy install.** Chat, Work and task pages read many times less from the database: on 10,000 tasks
  Chat opens in about 2 s instead of 14 s.
- **One page per result.** Every "Open result" (Work, Chat, chat apps, notifications) opens the task page at that
  exact result, status and action first; an earlier attempt opens on its own page with nothing that acts on the
  current one.
- **Live pages recover in about half a second** after your phone wakes or the network changes, without a gap.
- **Show advanced features** moved to Settings → General.

### Fixed

- **Send back never sends notes you haven't seen,** and a lost answer is never shown as done.
- **A result page sends its result panel once,** about half the size it was.

## 0.9.108 — 2026-11-14

Add projects from the browser, get back in when you forget your password, and pages that reconnect on their own.

### New

- **Browse… on Projects.** Pick a repository from a folder list instead of typing its path; `~/code/app` works in the
  path box too. A repository outside your projects folder can be added after you type your password.
- **`toolroll password reset`** gets you back in when you've forgotten your password, on the computer Toolroll runs on.
  It ends that account's sessions and lead tokens and says so before you confirm.
- **Try the sample project from the terminal:** press `s` on Setup, or run `toolroll welcome sample`.

### Changed

- **The sign-in page says how to get in** on this computer (where the saved password is, or how to reset it).
- **Pages reconnect by themselves** after your phone wakes or the connection drops, and show a small "Reconnecting…"
  or "Offline" only while that's true.
- **Send back works in the terminal app without a password** when you're the computer's local owner; approve,
  complete and send back in the shell say why when they can't and where to do it instead.

## 0.9.107 — 2026-11-13

A smoother install, an honest terminal when something stops, and sign-in links that stay private.

### Changed

- **The installer checks everything first.** On a fresh machine it lists every missing piece (Node, git, the Linux
  sandbox tools) with one block of install commands, so you fix it once. Install lines start with `apt update`.
- **Codex reads "(optional)" in setup** once Claude Code is installed: you need one coding agent, not both.
- **Sign-in links stay private.** `w`, `toolroll open --web`, `up` and the demo open the browser through a private page,
  so other users on the computer can't see the one-time link. `toolroll open --web` now waits until you're signed in.

### Fixed

- **The terminal says when Toolroll's background worker stops** on its own, instead of "Filed. Planning…".
  `toolroll --verbose` shows why.
- **A browser that can't be opened is said, not claimed.** On Windows, Toolroll tells you to set a password and sign in.

## 0.9.106 — 2026-11-13

Toolroll runs on the Node you just installed, and Linux says exactly what it needs.

### Fixed

- **Toolroll starts on current Node.** On Node 22.23+, 24.22+ or 26.13+ (SQLite 3.54) adding a project crashed the
  background worker; the Tasks list query now fits SQLite's new limit, and CI tests each Node's newest release.
- **No more "Planning…" forever after that crash.** The Tasks list loads again, including for very large task families.

### Changed

- **Node 22.20 or newer.** Older Node 22 releases can't open Toolroll's database; Toolroll now says so up front with
  how to get a newer Node.
- **Linux names every sandbox tool.** `toolroll` lists the missing ones (bubblewrap, socat, ripgrep) with one install
  line and creates nothing until they're there; then it starts without a password.
- **Quieter first minutes.** The installer outside a repository says how to start instead of starting in an empty
  folder, the log-in question waits for your first accepted result, and the containment note shows once.
- **The demo looks right.** Its Ready results show a real checked commit, and the phone banner wraps.

### Action needed

- Rolling back to 0.9.105 or earlier needs a Node whose SQLite is older than 3.54 (such as Node 22.22.0);
  `toolroll update --rollback` says so instead of starting a release that can't run.

## 0.9.105 — 2026-11-13

A first run that works without help: one way in, plain words, and results that say what's true.

### New

- **Help fits on one screen.** `toolroll --help` shows the main loop; every other command is under
  `toolroll internals`, and the scan options under `toolroll scan --help`.
- **The demo opens signed in.** `toolroll demo` opens your browser already signed in, no typed password.
- **Settings → Advanced.** Flows, other computers, spend, operating modes and the rest are one switch away. New
  accounts start with it off; existing accounts keep everything. Active safety settings always stay visible.

### Changed

- **No agent signed in? It says so.** A task filed before Claude Code or Codex is signed in says "No coding agent is
  signed in. Run `claude auth login`", and starts by itself once you do, with no restart.
- **Password-free from the first command.** Running `toolroll repos add` (or any command) before the first `toolroll`
  no longer turns password-free mode off. Only a person at the terminal can turn it on.
- **A Ready result has one clear button.** Plain Accept when its checks passed and its requirements are met; otherwise
  the page says what's missing. With no project check set, it tells you how to set one.
- **The installer starts in your repository** and checks for git 2.41 or newer up front. Pressing Enter at the quit
  question no longer adds a login item.
- **Smaller install.** The package is 4.2 MB instead of 6.8 MB.
- **Plainer words.** Task, approve, Ready, accept or send back; "Toolroll" everywhere, including file names
  (`toolroll-*` backups, exports and logs).

### Fixed

- **Every real build read "Accept without checks".** A result whose checks passed and whose requirements were met
  now reads plain Accept.
- **Slack on Node 22.13–22.18.** Global installs get the tested undici again.
- **`toolroll --port <n>` works,** and a password-free start picks the next free port.
- **Tasks on a phone** no longer squash the demo banner; row buttons fit at a desk; form fields have a visible edge.

### Action needed

- The daily audit log is now `toolroll-audit-<day>.jsonl`. Update any log shipper that watches
  `standing-orders-audit-*`.

## 0.9.104 — 2026-11-12

Finish a task from the terminal: accept, plan and retry without a password on your own computer.

### New

- **Accept a result in the terminal.** Press `c` on a Ready result to read its summary, changed files, requirements
  and check status, then accept it. If the result changed while you read, you're shown the new one.
- **Plan and retry in the terminal.** `p` asks for a plan, and a bigger first task asks straight away; you still
  approve it. After a crash, `r` retries your approved build, up to 3 times.

### Changed

- **Password-free mode is stricter.** Every request must come from this computer. Merging, releasing, pull requests,
  protected work, hands-off modes and settings still need your password.

### Fixed

- **The release page says why it couldn't read what changed.** A slow machine no longer loses the list.
- **No npm warning on first start.** `npx toolroll` no longer opens with a deprecation warning.
- **The guides match the app.** In the terminal, `b` sends a result back and `r` retries.

## 0.9.103 — 2026-11-11

- **Home shows releases, flow decisions and setup.** Home's list gains three groups. **Approve a release** lists releases waiting for your yes and releases whose publishing is held for you; the button opens the release page, where the approval happens. **Flow decisions** lists flow cards that wait on you (to decide, choose, answer a question, allow the browser, or move on after no reply); the button opens the card on its flow page. **Finish setting up** lists first-run steps you have not done yet, each with its own button. The top line now reads like "3 tasks and 2 other things need you"; the Tasks count in the menu stays a task count.
- **A release can only be approved under the release rules.** Before, approving a release from the plain task page, from Home or with `toolroll task approve` skipped some of the release page's checks. Now every approval road refuses a release for the same reasons the release page does: CI failed, the release check failed on this commit, the terms changed after an earlier approval, or the task was put away.

## 0.9.102 — 2026-11-11

- **Pages change in place.** Moving between Home, Tasks, a task page, Projects, Agents, Search and Settings no longer reloads the whole page. The menu stays put and the page changes with a short cross-fade: going deeper slides in, going back slides out (off when your system asks for reduced motion). Resting the pointer on a link reads its page ahead, so the click shows it at once. Back and Forward change the page the same way and return you to the spot you left. The link you pressed is marked, and a thin loading line shows when a page is slow.
- **Task pages open in place too.** A task with an open question, a running build or a result to review opens without a reload. An answer to a question is sent in place. A review keeps its section, its pinned lines and your note across Back, Forward and a reload. A page that asks for your password still loads as its own page, on purpose, and so do Accept, Request changes and Stop.
- **Home is grouped by what is asked.** One sentence says how many tasks need you, then the list is grouped: Approve a plan, Answer a question, Something went wrong, Review results, Needs you. Each group shows its exact count. The lead's last message is one line above the message box, and the words you type there stay in the tab until sent. With nothing waiting, Home shows what runs and what finished today. On a phone, the next task is a card with its one action.
- **Approve a plan from Home.** Select a row under "Approve a plan": the plan shows beside the list with one Approve button that stays in view. One press approves it, the row leaves the list and Home says "Approved." Nothing reloads, and the task page's one-click Approve acts in place too. This is offered only when no password is needed (Passwordless is on, or you are the local owner). Otherwise Home shows the plan and a link, "Review the plan", to the task page. Home never shows a password field, and a click made by a script never counts as a press.
- **Chat is in the menu.** Chat sits under Home in the menu, and New task is a plus beside the Toolroll name.

## 0.9.101 — 2026-11-10

- **The task page is one list of steps: Plan, Approval, Build, Review, Ready.** The step happening now is open, finished steps fold to one line each, and the one thing that needs you sits in its row. The plan reads as a sheet: the goal, what will change, how it is checked and, for a release, exactly what a yes agrees to. The Approve form is in the Approval row with the plan beside it, and a refused approval says why right above the form.
- **Watch the work from the task page.** Activity (or "Watch the work" on the Build step) opens a panel with what the agent said, each action as one quiet line (read, edited, ran a command, with its result) and the notes people sent. The message box under it follows what the attempt takes: a note it reads now, a note for when it next starts, or one plain sentence when it takes none. With no attempt running it is the task's conversation with the lead. On a wide screen the panel sits beside the steps; on a phone it opens full screen. Decisions stay on the page: no approval and no password field is ever shown in the panel.
- **No amber.** What waits on you is marked in ink: a solid "Needs you" chip, an ink outline on the waiting panel and the one solid button. Blue still means running, green passed, red failed. If you picked your own accent colour in Settings, "Needs you" follows it.
- **A cancelled task can no longer be approved.** Before, a page left open or `toolroll task approve` could still approve a task that had been cancelled elsewhere. Now every road refuses and says the task was cancelled, and nothing is recorded.

## 0.9.100 — 2026-11-10

- **An update whose new version never starts completely is now rolled back without asking you to unload the service by hand.** When Toolroll can prove the service still loaded is the one this update installed, running its new version on this database, it stops that service itself and puts the previous version back. If anything doesn't match, nothing is stopped and the message says why.
- **An agent cut short shows as Stopped, not Failed.** When a restart or a stop ends an agent's run before it finishes, the run now shows as Stopped, so Failed means the work itself failed.
- **A chat message that was dropped stays dropped.** When a chat is disconnected while Toolroll is still working on a message from it, the late answer is no longer saved or sent, and a dropped part of a reply is never brought back by a later update.
- **Teams keeps trying to send, like Slack and Discord.** A reply Teams fails to take is no longer given up after 20 tries. It waits longer between tries (up to 5 minutes) and goes out when Teams takes it. The three apps now share one retry rule.
- **People lists only invites that can still be used.** An invite that was already used no longer shows as open.
- **A claim on a finished task is refused, and says why.** `toolroll claim` on a task that is done, failed or cancelled now answers `closed` with the task's state and a next step that works for that task (`task requeue` when a rerun would be accepted, `task state <id> queued` for a cancelled task, otherwise `task show`). Before, it took the task and marked it running again. A worker whose lease ran out can't renew it onto a task that was closed meanwhile either (`heartbeat` answers `closed`).
- **`toolroll worker release` hands a task back in one step.** Releasing the lease and putting the task back in the queue now happen together, so another worker can no longer claim the task in between and then see it marked as waiting. Releasing the same lease twice changes nothing the second time.
- **No false "stalled, retry it" notice for a task that is already closed.** When a build or scouting attempt uses up its retries on a task a person already marked done, failed or cancelled, the task keeps that state, and no incident, hold or notification is added. The failed attempt is still recorded.

## 0.9.99 — 2026-11-09

- **A Toolroll update interrupted while the new service was starting no longer gets stuck.** Before, an update killed in that short window left new work paused until someone edited a file by hand. Running the release again now finishes the update when the new service is running, and puts the previous service back once the new one is proved gone. Nothing is stopped on a guess: a new service that is loaded but never answers is left alone, and the message names the one command that stops it.
- **Update steps are one list.** The 17 steps an update records, and what a stopped update at each step needs, now live in one file that every part of Toolroll reads. A step name this version doesn't know is refused instead of being treated as "roll back".

## 0.9.98 — 2026-11-09

- **Start a small task from chat in one step.** Ask the lead for one small, clear change ("just fix the typo in the footer") in web chat, Telegram, Slack, Discord or Teams, and it drafts a Start work card. Your own tap (then "Yes, start work") files and approves it under the same rules as the New task form's Build: small changes only, Toolroll's size check must agree, your chat approval setting and limits apply, it must start within 30 minutes, and you still accept the result before it's finished or published. On web chat the card opens the full terms to confirm. On Telegram you can also reply yes to the card, and the reply links the task it started. In Teams, and in Slack when a word in the request would show as an emoji, approval cards open the review page instead of taking a tap, so what you approve is always shown exactly as written. Anything bigger becomes an ordinary task card, and the lead can never start work itself.
- **Approved work starts within a second.** Approving a plan or a merge, by any road, now tells the builder at once, and phone notifications, webhooks and Telegram messages go out within seconds instead of up to a minute. Pull requests waiting on CI are checked every 30 seconds instead of every 5 minutes.
- **A quieter idle builder.** An idle builder now checks for new work once per process instead of once per project and build slot, so it uses far less CPU while nothing is happening.
- **The lead is asked for shorter answers in plainer words.** Its instructions now ask for the answer first, in one to three sentences, in everyday words and without an account of its own steps, in the browser and the terminal as well as the chat apps. How much shorter real answers are has not been measured yet; `node scripts/lead-answer-eval.mjs --real` now reports answer length and wording.
- **Home shows three groups: Waiting on you, Working, Done.** What asks something of you comes first (decisions, then results to review, then what is blocked), then what is running and what waits its turn, then up to eight tasks finished in the last 7 days. The figures above still open the same Tasks lists and count the same things; "Needs you" now reads "Waiting on you" and "Finished" reads "Done".
- **The same figures in the terminal and in chat.** `toolroll status` (and `--json`, as `figures`) and `/status` in chat start with "Waiting on you N · Running N · Queued N · Done N", the counts Home shows. A provider that needs a sign-in is still said first. The terminal UI lists tasks under the same three headings as Home, with cancelled and other tasks last under Other.
- **Plainer wording on a few cards and phone status lines.** "Plan" instead of "scope", "Your sign-in changed. Sign in again.", "Audit log" in every menu, matching the page it opens.

## 0.9.97 — 2026-11-09

- **Chat answers feel instant, everywhere.** On the web, Telegram, Slack, Discord, Teams and `toolroll chat`, your message gets an acknowledgement at once (👀 in chat apps, a status line on the web and in the terminal), you see what the lead is doing in one line, and the answer appears as it is written. Cards and buttons come when the answer is finished, as before.
- **Safer chat text.** A reply in Slack can no longer ping `@here`; `toolroll chat` no longer lets reply text change your terminal; a half-written answer never shows a password-like string or an approval button.
- **Failures say why** ("its sign-in may have expired") on every surface, and a failed reply on the web survives a console restart.
- **Quick answers (off by default).** Short read-only questions can use a faster model and move to Opus the moment they touch work. Turn it on in Settings → Lead after running `node scripts/lead-answer-eval.mjs --real`.
- **Slack:** reinstall the app once (Settings → Chat apps → Slack → app manifest) to get the 👀 reaction.

## 0.9.96 — 2026-11-08

- **Tables in Telegram are readable on a phone.** Each row is a short list item with its name in full, and anything shared by every row is said once at the top, instead of a squeezed grid of cut-off words.
- **No more false git alerts while you use Claude Code beside Toolroll.** A Claude Code plugin briefly links a checkout's index while it looks at changes; Toolroll counted that as tampering in other checkouts of the same repository and stopped releases and builds. Real tampering is still caught.

## 0.9.95 — 2026-11-07

- **Cards in chat, and approving from chat.** Slack, Discord and Telegram show tasks, plans and results as proper cards. Anything that needs approval can be approved there by a person with authority, the same as on the web; long terms link to the review page.
- **Results keep moving after an agent finishes.** Send a finding to the task that owns the code: the running build gets it, or the next attempt. The owner must accept it, saying what changed, or reject it with a reason that names a file. Reading it closes nothing, and after two rounds it comes to you.
- **A failed check gets one owner and a limited repair.** The same failure on the same commit never starts a second repair. Sign a mode with repairs on and it runs by itself, up to its limit, inside the plan you approved. Without that, the failure waits for you to start a repair.
- **Handover note.** Every task has a note built from Toolroll's records: current commit, decisions, rejected approaches, open findings, checks and the next action. A fresh agent starts from it. Read it on the task page or with `toolroll task handover`.
- **Before and after.** Save a failing result and rerun the same check on the latest commit. If the code moves on, the evidence says it is out of date. A bug fix can also ask for a failing test first.
- **What a provider said when an attempt failed is saved** (`toolroll captures`), so a real used-up plan can be recognised later. Nothing routes on it.
- **Pull requests that can affect upgrades now run the upgrade test in CI**, so a broken upgrade shows up before a release.
- **Fallback agents.** A project can name up to three agents to switch to when the first one runs out of its plan. A plan entry is used only after Toolroll proves that login live; paid entries need your permission in the mode you sign.
- **Clearer storage permission.** When macOS needs Full Disk Access before a build can start, Toolroll names the program that needs it, holds the work, and shows it under Needs you with Try again.
- **Git incident alerts are accurate and quiet.** False alerts while Toolroll tidied old checkouts are gone. A real one names what Toolroll was doing, that checkout is left alone for a day, and alerts are limited to a few per checkout per day.

## 0.9.94 — 2026-11-07

- **Small tasks start in one step.** For small work you start yourself, New
  task shows the exact terms and **Build** is your approval. If the change
  grows past small, Toolroll stops and asks you to approve it to keep it.
  In the terminal: `toolroll task new "<what should change>" --repo <project>`.
- **Start a task from a GitHub issue or pull request.** Paste the link in New
  task, or use `toolroll task new --from <url>`. Toolroll quotes the text as
  written outside Toolroll, and you read it before filing it.
- **Needs you now holds only what needs you.** Things that are simply waiting
  say what they wait for, and the task page, chat, the terminal and pings all
  say the same sentence. Pings are one line with one button ("#41 is ready to
  review").
- **Fewer pages and fewer words.** Home has Needs you, Running and Waiting;
  Tasks is the one list. Old links still land in the right place. A result has
  Accept, Send back and Retry; a plan has Approve, Request changes and Reject.
  One set of keyboard shortcuts works in the console and the terminal.
- **"Can I merge?"** One checklist on each task: plan, build, checks,
  requirements, pull request, review comments and release check.
- **A code map for each project.** `/projects/<name>/map` and `toolroll map`
  show the areas, files and exports of your main branch, generated by Toolroll
  itself with no agent or model. Builds and the lead can read it, and the page
  reports how builds with the map compare to builds without it. Turn it off
  per project in its settings.
- **Flaky tests**: each project lists tests with mixed outcomes under recorded
  conditions, from local checks and GitHub CI re-runs, with history and one
  action, "Make a task to fix it". `toolroll flaky list|show`. Read only:
  nothing is rerun and no check changes.
- **Lesson notes**: when a revision passes a test that failed, Toolroll
  proposes a note with what was recorded. You put it in your own words and
  accept it as a decision, then see how often that test fails afterwards.
- **Last included in a run** on lessons, references and decisions, and
  decisions now reach runs in projects with no other knowledge.
- **Clean up** in Settings → Knowledge proposes retiring, merging or settling
  memory entries. Nothing changes until you accept, and restore and undo merge
  are there when you change your mind. `toolroll memory tidy|restore|unmerge`.
- **Toolroll cleans up task folders nobody is using.** A task idle for 14
  days now loses its working folder even if its result is still waiting for
  review or the task never finished, as long as nothing would be lost: no
  uncommitted changes, every commit on its branch, nothing running in it.
  Reviewing, Accept, Send back, Run checks, Retry and Resume all keep working;
  the next run makes the folder again from its branch. Choose 7, 14 or 30
  days or never in Settings → Storage, or with
  `toolroll storage cleanup idle <days>`. `toolroll storage` shows what the
  next sweep would free.
- **Folders with uncommitted changes are listed, never removed.** Settings →
  Storage and `toolroll storage` now show them so you can decide. Storage
  calls these "task folders" now.
- **Builds that vanish recover on their own, within limits.** A lost build
  counts once and retries up to three times. Past that, or with no budget left,
  the task stops and says why.
- **A missing check verdict gets one automatic recheck** of that exact commit,
  with no agent, instead of waiting for you.
- **The builder comes back after a crash.** Toolroll restarts it only if you
  left it on and it can prove the old process is gone. If you turned it off, it
  stays off.
- **A changed route is one Approve.** When a task's model route changed since
  you approved, you see one line saying what changed and approve once.
- **One release command.** `toolroll release <branch>` works out the next step,
  picks up what a stopped deploy left, and updates a branch that is behind main.
- **Toolroll knows which computer it is on, even if the network renames it.**
  A release no longer waits forever on "the computer that ran build #N".
- **Checks say how they ran.** Each check launch records its sandbox, and the
  result page and release card show it. A check with no record reads unknown and
  is never carried forward as sandboxed.

## 0.9.93 — 2026-11-06

- **Approve a release with one tap.** When a release is ready for your yes,
  your phone gets one notification ("A release is ready for your approval")
  that opens a single screen: what changed since the last release, the
  GitHub checks, the full terms, and one **Approve release** button. Approve
  and walk away: it deploys only after everything passes, and you hear back
  only if something fails. In the terminal, `toolroll release approve` finds
  the release itself — no task names or codes to copy.
- **No more "Confirm it stopped".** When a finished build's process record
  is incomplete, Toolroll now checks the computer itself, stops anything left
  over that it can prove is that build's, and carries on. The task says
  "Making sure build #N stopped. This clears on its own." Releases wait
  through it instead of stopping.
- **Checks record what they saw.** Each finished check now keeps an advisory
  record of the exact code, conditions and failures, groundwork for a list
  of flaky tests and for lessons from fixed failures. It never changes a
  check's result.

## 0.9.92 — 2026-11-05

- **Toolroll learns which cheaper models do the job.** Every task now gets a
  result record (see it on the task page, or run `toolroll models results`).
  Once a cheaper model has done well on a project's small or routine tasks,
  Settings → Models suggests it, with the evidence. Accepting needs your
  password and only affects that project's eligible tasks; if the cheaper
  model then does badly, Toolroll switches back on its own and tells you.
  Approvals show a line saying why a model was picked. Also in the terminal:
  `toolroll models suggestions`, `accept`, `dismiss`, `turn-off`.
- **Try a cheaper model on the next 10 tasks.** When a cheaper model has no
  track record yet, Settings → Models offers a trial. Each trial task says
  "trial 3 of 10" and must be approved by a person; Stop ends it any time
  (`toolroll models try` / `stop`).
- **See what it saved.** The Spend page and `toolroll spend` show cost per
  task before and after each rule or trial — observed, not a promise, and
  only once there are enough priced results.
- **Project memory is changed by a person only.** A personal API token used
  from the remote CLI could record or retire project decisions without a
  password; now it can't, and neither can the lead. Reading memory works as
  before.

## 0.9.91 — 2026-11-04

- **A deploy checks your HTTPS console before it changes anything.** If the
  console you reach Toolroll through (over Tailscale, say) doesn't answer, the
  deploy now stops before it pauses new work or stops the running service,
  and says to bring the console back. It used to find out only at the end,
  with the new version already running and new work paused.
- **A release finishes a deploy that stopped after the new version started.**
  If a deploy's last check failed once the new version was already running
  (an HTTPS console that didn't answer, say), `toolroll release` sent you to
  `toolroll release --recover-deploy`, which sent you back, and new work
  stayed paused. Rerunning the release now finishes the deploy: it checks
  the new service, both consoles and the project workers, then lifts the
  pause.
- **A resumed release reads its task with its own build.** It used to call
  whichever `toolroll` came first on your PATH, which until the release
  relinks it is still the previous version and can't open a database the
  deploy just upgraded.

## 0.9.90 — 2026-11-04

- **Type `toolroll` and you're in.** At your own terminal, bare `toolroll`
  starts Toolroll on this computer (or opens the one already running) and
  shows your tasks, what each agent is doing and what needs you, right in the
  terminal: file a task, read the full plan and approve it, stop, revise,
  complete, answer a question, or press `w` for the browser. `toolroll --web`
  opens the browser instead, `toolroll open` gets you back in signed in, and
  `toolroll welcome` walks the three setup steps. Scripts, agents and
  `--json` see exactly what they did before.
- **No password on your own computer.** A new install started with
  `toolroll` has one owner and no password or login file. You can file
  tasks, chat with the lead, approve plans for work you start, answer
  questions, stop, revise and complete work, and add projects. Hands-off
  modes, merging, releases, people and access, and most settings ask you to
  set a password first: the page says **Set a password**, or run
  `toolroll password set`. Agents always run inside the fence while this is
  on. Existing installs keep their passwords and work as before.
- **A first result in three steps.** The welcome page (and
  `toolroll welcome`) asks for your agent (Claude Code or Codex, with the
  command that signs each in), a project (a folder, one of your GitHub
  repositories, or a small sample project) and a first task from a few
  starters.
- **One-line install opens Toolroll.** `curl … | sh` now opens Toolroll in
  your terminal when it finishes. Without a terminal it prints the exact
  command to start it.
- **Keep it running, or stop it.** Quitting asks once whether Toolroll
  should keep running in the background. `toolroll background on|off|show`
  changes that later (a login item on macOS, a user service on Linux), and
  `toolroll stop` stops it with running work saved.
- **Browser changes need this browser's key.** On an install that only
  listens on this computer, a signed-in cookie alone can no longer change
  anything: a page on another port can read but not act. After Toolroll
  restarts, an open tab says **Reconnect**: run `toolroll open`, or type
  your password. The first start of this version asks open tabs to reconnect
  once.
- **Port 4180 already taken?** A new install picks the next free port and
  keeps it, instead of failing to start.
- **Your saved login stays out of every build.** Builds could never read your
  saved login, but one saved after a build had already started was missed.
  Saved logins now live in a private folder next to the database that every
  build is denied as a whole, on macOS, Linux and with Codex. The next start
  moves an existing saved login there for you.

## 0.9.89 — 2026-11-03

- **The app no longer freezes when a drive stops answering.** If an external
  or network drive holding one of your projects stalls, every other page keeps
  working: that project's pages say its folder is unavailable instead of
  hanging the whole app. Filing a task into a project whose folder isn't
  answering is refused with a plain explanation, so nothing waits forever.
- **A flow's main button no longer changes under your tap.** When a card starts
  waiting on you, the flow page's main button turns from New card into Review.
  A tap at that moment now does what the button showed when you pressed it,
  and the switch happens a moment later with a short note ("Review is next.").
- **Every Settings save goes to the right place.** Each Settings form, on
  every page, is now checked to post where it should, so a save can't quietly
  go to the wrong address again.

### For developers

- **Every walkthrough runs on every pull request.** All the scripted
  end-to-end journeys (task, stop, mail and onboarding included) now run on
  Linux in pull request CI, not only in the Mac release check.

## 0.9.88 — 2026-11-03

- **Every text box looks the same, and calmer.** Wherever you type or pick
  something, the field is one soft filled shape with its label above and any
  hint or error below, with no outlines at rest. Text boxes grow as you
  write, so there are no resize grips. On a phone, fields are larger and easy
  to tap.
- **A message box like the chat apps you know.** The lead chat has one
  rounded box with a **+** menu, a chip that shows the project, and a solid
  round send button that turns into Stop while the lead works. The task
  conversation's box has the same look.
- **Conversation settings moved into the + menu.** The automatic crew
  updates, conversation details, End the conversation and the link to Lead
  settings now open from **+ → Conversation settings** instead of sitting
  under the chat box. Escape closes it.
- **New task matches.** Pick the project from the chip in the box, and turn on
  "Read code before planning" with one tap.
- **A filled phone dock**, matching the new look.

### For developers

- **Faster checks.** Pull request CI finishes in about 8 minutes instead of
  about 19: test shards are balanced by measured time, and macOS runs only
  the tests that depend on macOS (the nightly run still covers everything).
  The scripted end-to-end journeys now run on every pull request, as an
  advisory check. The Mac release check uses more of a busy machine.

## 0.9.87 — 2026-11-03

- **The whole app is redesigned.** Every page, from sign-in to Settings,
  now has one calm look: the same buttons, forms, status words and phone
  layout everywhere, and amber only for what needs you.
- **A new Home.** One summary of where things stand and one Needs-you count,
  the same count you see in the side rail, the phone dock and the tab title.
- **A new task page.** One column with a five-step progress line (Plan ·
  Approval · Build · Checks · Ready), then Plan or Result, Activity and
  Attempts. Approving asks for a password only when one is needed: with
  Passwordless or a remembered password it is one click, and an automatic
  rule shows nothing to press. The box keeps the exact terms it showed you;
  if they change, it offers Reload, never a yes.
- **Tasks, as a list or a board.** Filter by project and by Needs you,
  Running, Queued or Finished, each with its count; each waiting task says
  what it asks for and offers one action.
- **Ship shows how long each check took**, every pull request check on one
  timeline.
- **Release progress.** A release task shows every step in order, where it
  stands ("Deploy to this Mac · Step 6 of 13") and why it stopped.
- **A new lead chat**, plus **⌘K search** from anywhere and a `/search` page.
- **Flows on the phone.** The flow canvas pans and pinch-zooms on a phone,
  and the Flows list, templates, kits and starter flows are on the new look.
- **Settings in eight groups**, with what needs you at the top. Each section
  saves on its own. Spend and Models live in Settings too.
- **A first-run guide at `/welcome`**: set a password, add a project, pick an
  agent and models, turn on phone alerts, file a first task. The next step is
  always the one highlighted.
- **New task is one box**: pick the project, type, send. Everything else is
  under More options.
- **Some Settings saves work again.** Turning sign-in with a provider on or
  off, turning Passwordless on, request limits and adding a tool no longer
  fail with "Toolroll refused this (404)", and a save that stays on the same
  page now shows what was saved.
- **From the terminal:** `toolroll task ship <task>` shows a task's pull
  request checks, `toolroll release status [<task>]` shows release progress,
  `toolroll task list --view queued` lists queued work, and `toolroll release
  --branch <name>` releases a branch named like one of the command's words.

### Safety

- **Approving a flow's script is bound to the exact version you read.** If
  the script changes after you looked, the approval doesn't count.
- **Changing a flow ends its "run on its own" approvals**; it waits for you
  again.
- **Password pages open no live connection** to the rest of the app.
- **Project credential forms always show the password field**, even with
  Passwordless on (Where builds write, Home folder, Check access, Network).
  Before, they hid it and every save was refused.
- **Choosing providers no longer widens by accident.** "Any provider" now
  means every provider ticked; ticking some saves exactly those.
- **Releases ignore the advisory youiyoux check**, so a design warning never
  holds up a release.

### For developers

- **youiyoux enforces the kit in CI.** A pull request that adds design drift
  against the shared kit (`src/design/KIT.md`) fails the youiyoux job.

## 0.9.86 — 2026-11-02

- **Old tasks tidy themselves.** A routine's newer run puts away its older
  ones, a release task goes once its version ships or a newer attempt
  replaces it, and a "Checks failed on main" notice goes once main passes
  again. Running work, tasks you filed, and tasks handed to a person are
  never touched. Each one says why it was put away.
- **Put away old tasks, in one step.** Needs you → **Put away old tasks**
  shows exactly what would go and why, grouped, with a box to untick each
  one; your password puts away exactly that list. **Put away** works on a
  single task too. Nothing is deleted: the **Archived** view keeps every
  task's history and has **Restore**. The same from the terminal:
  `toolroll task tidy --preview`, then the `--apply --digest` command it
  prints; `task archive`, `task restore`, `task list --view archived`.
- **Flows can drive a browser, once you allow it.** A flow step that starts a
  browser (like the nightly journeys) now runs in its sandbox when a person
  has allowed it: **Allow browser** on the flow page shows the exact script
  and asks for your password, or `toolroll flows browser <flow> on`. Changing
  the script ends the approval. Without it, the step waits with one line
  saying what to allow, instead of crashing.
- **Deploys no longer stop halfway.** A deploy now proves the release
  read-only and writes its "deploying" marker separately, so it finishes
  instead of stopping with "attempt to write a readonly database".

## 0.9.85 — 2026-11-01

- **Point at the exact screenshot.** Choose **Comment** beside a result's
  screenshot and your note, the chat confirmation and the revision all carry
  that exact image. In chat, reply to a screenshot and the note keeps it. A
  screenshot that later stops verifying never blocks you: keep the note
  without it, and the original stays in history.
- **Projects → Activity.** See the project's Ready backlog and the last 60
  days of finished work: revisions, recorded spend and how much of it is
  known, who completed what, and check outcomes. The lead can read the same
  report (`get_project_activity`), and so can `toolroll project activity
  --json`. Unknown costs stay unknown.
- **youiyoux change requests become tasks by themselves.** In a project that
  uses youiyoux, each open change request in `.youi/requests` is filed once as
  a task with its goal, exclusions, files and requirements, and waits for your
  approval: no mode, grant or schedule approves it. Toolroll writes the task's
  status beside the request for youiyoux to show, with links to the task and
  to what needs you (your console address, or this computer's own console).
  Settings → Integrations has a youiyoux row per project, with **Turn off**.
- **Approve youiyoux requests from chat, all at once.** Each pass sends one
  card to your paired chat listing every new task with every word of its
  terms, with **Approve all** and each task's own **Approve**, two taps each.
  Only the exact words shown are approved; a task whose terms changed, or that
  doesn't fit one message, is named and left for Toolroll. Needs approving
  from chat turned on.
- **A task shows the youiyoux request it came from**: the request, page,
  component and file:line, on its page and its approval.
- **youiyoux options requests: options back on the Screens canvas.** An
  options request becomes a task that may write one file, its options. Once
  the result is ready for review, Toolroll copies that file from the result
  into the project for youiyoux's hub, only when it is safe and never over a
  file already there. Picking an option or dismissing them in the hub marks
  the task complete without merging its branch, with who decided what in its
  history; a task that needs more stays ready for review and says why.
- **A youiyoux request's status reads done once its task is complete.**
- **Security updates.** The mail, Slack and Discord libraries and their
  dependencies are updated, closing five of seven known vulnerabilities. The
  remaining one sits inside the sandbox library, has no fix yet, and is in a
  part Toolroll never runs.
- **A short README**, with guides for the rest and a page written for
  agents (`docs/agents.md`, `llms.txt`).

## 0.9.84 — 2026-11-01

- **An honest Spend page, in Settings.** See API dollars, plan usage and
  unknown cost separately — never added together, and unknown never shown
  as $0 — by project, model, role and person, with the most expensive runs
  and a CSV export. Settings → Spend holds your monthly limits.
- **One Models editor (Settings → Models).** "Sized by job" is the default:
  Haiku 5.5 for small tasks, Sonnet 5.5 for routine ones, Opus 5.5 for large
  or risky ones, and Opus 5.5 plans and reviews. "Opus for everything" is one
  click away. Every change shows its exact before → after first, needs your
  password, and is logged; approved work keeps its models. "Switch to it"
  appears when a newer model ships. A fresh install now starts on Sized by
  job instead of needing a terminal command.
- **A safer first-account page.** The setup code page now locks after five
  wrong tries (with how to get a new code), and only accepts submissions from
  the page itself.
- **No more dead ends on first run.** "Connect a builder" opens the steps to
  do it, the setup checklist knows when a builder is connected, model names
  read plainly, and `toolroll up` prints the exact command to read your
  sign-in details.
- **Settings, rebuilt on one frame.** A clearer layout and one consistent
  way to confirm sensitive changes: each one shows exactly what it asks for,
  can't be sent twice, and keeps what you typed if it's refused.
- **The console answers right away.** Projects are checked in the
  background; a project only becomes visible once its folder is confirmed.
- **CI** jobs now have time limits.

## 0.9.83 — 2026-10-31

- **A folder that doesn't answer can't freeze the console.** A disconnected
  drive, an iCloud-synced Documents folder or a pending macOS privacy prompt
  used to stall the whole console at startup. Folder reads now run in a
  separate, time-limited process: the console keeps answering, and the one
  page that needed the folder says it didn't answer.
- **Projects come back by themselves.** A saved project whose folder was
  away when Toolroll started connects as soon as the folder returns, with no
  restart. It reconnects only to the same folder it was saved as, and a
  project you remove stays removed.
- **Safer project paths.** A project's access is decided from its real,
  resolved location, never from how its path is spelled.

## 0.9.82 — 2026-10-31

- **A failing nightly holds your releases.** Turn it on with
  `toolroll release nightly --github` (your password). When a lane of your
  project's GitHub nightly fails on main, every deploy, the merge and the tag
  of a release wait until a later nightly passes that lane, and Needs you
  says which lane and why. A release whose own pull request re-ran that lane
  after the failure, with the same CI files, goes through. A nightly that
  can't be read gives a warning, never a pass.
- **Every run and chat turn records the model and cost the provider
  reported:** the exact model id, provider turns, cache-aware tokens, and
  cost, with API dollars, subscription usage and unknown kept apart (unknown
  is never shown as zero).
- **Evals (groundwork).** `toolroll evals` runs repeatable test tasks in
  throwaway worlds, graded by a separate checker process the agent can't
  reach. Ten starter tasks ship as drafts; real comparison runs stay off
  until they're validated.
- **CI:** required checks report under their exact names on every pull
  request; a slow git config read now says it timed out instead of blaming
  the project's config.

## 0.9.81 — 2026-10-30

- **The release proof works after the merge.** GitHub empties a CI run's
  pull-request link once the pull request merges and its branch is deleted,
  so 0.9.80's tag could never prove its checks and wasn't published. A run
  with no link now stands only when its branch has had exactly one pull
  request, ever, and that pull request merged into main. 0.9.80's changes
  ship in this release.

## 0.9.80 — 2026-10-30

- **Each test runs once, where it adds something** (docs/plans/test-matrix.md).
  Pull requests run the unit suite on Node 24 (Linux and macOS) and every
  area lane (Windows, Linux fence and cgroup, git 2.41 and 2.47); a pull
  request that only changes Markdown under `docs/`, the changelog or the
  README skips the area lanes. Node 22 runs on Linux and macOS once per
  release, on the `release-*` branch's pull request, in the new
  Release candidate workflow. Release tags no longer rerun the macOS suites:
  a release proof reads GitHub's record that the tagged tree passed every
  required check on its pull request before npm publication. A push to main
  typechecks and builds, and runs the full CI only when it can't prove the
  merge commit was tested. The nightly runs everything. A release now needs
  every required check executed, never skipped, and refuses to merge while
  main's branch protection doesn't require all of them. Hosted unit shards
  require their platform's native fence attacks to run.

## 0.9.79 — 2026-10-29

- **`toolroll release` rides out a short network failure instead of
  stopping.** A read from GitHub or git (`gh api`, `gh pr list`,
  `git ls-remote`, `git fetch`) that fails for a passing reason (no
  connection, a name that didn't resolve, a timeout, a 5xx, an answer cut
  short, GitHub's secondary rate limit) is asked again with backoff for up
  to about three minutes, saying why once; then it stops with the original
  error. A definitive answer (404, 401/403) is never asked again. A merge or
  a tag is never sent twice blindly: after a lost answer the release reads
  GitHub to learn whether it happened, and asks again only when it didn't.
  When main's branch protection can't be read, the release now says
  "Couldn't read GitHub's branch protection" instead of "main's protection
  doesn't hold", and still stops.

## 0.9.78 — 2026-10-29

- **Toolroll says when it is restarting.** The worker and console now record
  when they start, keep a heartbeat every 15 seconds, and record when they
  begin stopping and when they have stopped. While one is stopping it takes no
  new work, `/healthz` answers "draining" at once, pages say "Toolroll is
  restarting", and a new start waits only until the old one has finished
  stopping instead of a fixed window. A worker that stopped cleanly never
  holds its projects. A second live `up` is still refused.
- **The database is copied every few minutes.** Besides scheduled backups,
  the worker copies the database online every 5 minutes (change it, or the
  folder, in Settings → Backups), checks each copy and keeps the newest 24
  and one a day for a week. It never holds up the console or the worker. A
  deploy uses the latest copy when it is recent and matches the database
  exactly, instead of making a new one. Restoring stays a manual
  `toolroll restore`.
- **See where the time went.** A task's page has a "Where the time went"
  section under Details: when each part of its release check started and
  ended, and each step of its deploys, including what a deploy waited for.
  Console pages that take over a second keep a short record of where the
  time went, which an instance operator reads on `/health`. Only page names,
  step names and reasons are kept, never addresses or form contents.
- **A crashed worker is noticed in a minute, not three.** Workers check in
  every 15 seconds and are treated as gone after a minute of silence. A
  project lease is never taken for longer than a minute.
- **A release's version bump alone no longer owes the upgrade path.** Toolroll
  now decides from both commits' verified files that package.json and
  package-lock.json changed only in the project's own version (the check's
  own rule); any other change to them still owes it.
- **The macOS suite runs on the candidate before it merges.** Pull requests
  and main pushes now run the unit suite on hosted macOS with Node 22 and 24,
  in four shards each, joined into `node 22 · macos-latest` and
  `node 24 · macos-latest` exactly like the Linux checks. `toolroll release`
  waits for them; main's protection not requiring them yet is reported, not
  refused. After the merge, publication waits only for the tag's publish job,
  no longer for main's own CI run on the merge commit. The nightly and tag
  macOS jobs are renamed so no other workflow shares a required name.
- **A release is published without waiting for Homebrew.** `toolroll release`
  ends with "Published; Homebrew pending" once npm and the GitHub release are
  verified, instead of waiting up to 45 minutes for the tap's checks. Homebrew
  is its own state in the release journal (pending, failed or current), and
  running the same command again finishes it: it waits for the tap change's
  checks, then merges exactly that change, with the checksum still taken from
  npm's tarball. A tap already on a newer version is never moved back, checked
  again right before the merge.
- **A release whose checks run outside the sandbox now reruns its own check
  after Toolroll's machine fails.** Such a release can't carry later commits,
  so it used to file without release terms, and a check stopped by Toolroll's
  own shutdown, a lost build or a command that never started waited for a
  person. Its approval now seals a release check purpose instead: the check
  is held to the release's rules (a complete report, no CI standing in for
  its units), and only a failure Toolroll itself confirmed as its own
  infrastructure reruns, on the same commit under the same approval, at most
  twice. Another commit, a changed scope, release check or check access, or
  an approval that no longer stands never reruns. It never carries a later
  commit. (Schema v138 adds the column; saved scopes are unchanged.)
- **A deploy no longer gets stuck behind an `up` that won't stop.** When the
  old service's processes outlive their stop (a supervisor that exited while
  its `up` ignored SIGTERM), the deployment stops them itself, but only
  processes proved, by exact runtime path and arguments, to be that service's
  supervisor, `up` or console and worker. Anything it can't prove refuses and
  nothing is signalled.
- **A killed `up` no longer blocks the next start for three minutes.** `up`
  records each process it gives its worker credential to. A new start that
  proves every one of them has exited signs the old worker off and takes over
  at once; a second live `up` is still refused.
- **`up` signs off however it is stopped.** SIGTERM, Ctrl-C, its supervisor
  dying or its channel closing all end with the worker retired. A stop that
  hangs past the worker's grace stops the console and worker outright
  instead of waiting for launchd to kill it.
- **Deployments wait long enough, and say why.** Restoring the previous
  service, starting the new one and waiting for its project leases now allow
  two minutes (past a stale worker heartbeat's one) and name what they are
  waiting for. "Current work must finish first" now says what is running and
  what to do.
- **One command puts back a deployment that stopped half way.**
  `toolroll release --recover-deploy` shows what recovery will do for the
  unfinished deployment; `--yes` does it: stops only that service's proved
  leftovers, starts the previous service again and lifts the update pause.
  It is safe to run again.

## 0.9.77 — 2026-10-29

- **CI finishes in about a third of the time.** The unit suite runs in four
  shards per Node version instead of one 14–21 minute job. The required
  checks keep their names ("node 22 · ubuntu-latest", "node 24 ·
  ubuntu-latest") and pass only when every shard passed on the tested commit
  and the shards together ran every test file once, so main's branch
  protection needs no change. A flaky shard reruns in minutes, not twenty.
- **The release check's real-model journeys start sooner.** They run in the
  browser lanes as soon as the scripted journeys end, instead of also waiting
  for the unit suite; the check's load budget is unchanged.
- **An automatic release checks while CI runs.** With "Approve automatically
  when checks pass" on, the release files its task and runs its check beside
  CI instead of after it. Toolroll approves it only once every pull request
  check passed on the commit.
- **A release asks for your approval while CI runs.** `toolroll release` files
  the release task and asks you right away instead of waiting for GitHub's
  checks; after you approve, the release check runs beside CI. The approval
  says "GitHub's checks are still running; nothing deploys until they pass."
  Nothing is deployed, merged, tagged or published until every required check
  passed on the exact commit, read again right before the deploy; if one
  fails, the release stops before the deploy. A check that already failed
  still stops the release before anyone is asked.
- **The console stays responsive while builds and checks run.** `toolroll up`
  now runs two processes: the console (pages, sign-in and approvals) and the
  worker (builds, checks, follow-ups and housekeeping). On a copy of a real
  database, the slowest console answer during a heavy check fell from about
  5–6 seconds to under 0.3 seconds. A worker that crashes is started again
  and recovers its interrupted work as a restarted `up` does; a stop still
  lets running builds finish first. A running check's progress is saved at
  most once a second, and its final result at once. `--single-process` keeps
  the old one-process layout.
- **Console pages open faster and stay quick while work runs.** The sidebar,
  the Tasks count and the crew list are read once per database change for each
  person instead of up to four times per page, and before a page is drawn they
  are read on a background thread so the console keeps answering meanwhile.
  The chat landing's lists are kept the same way, and the task page reuses its
  "behind main" line for 15 seconds instead of asking Git twice per view. On a
  copy of a real database: /board 348 → 26 ms, /agents 320 → 4 ms, /chat 905 →
  19 ms, a task page 1.5 s → 0.2 s; with the database changing 40 times a
  second, pages take 0.27–0.47 s and the console answers other requests in
  about 1 ms (before: 0.35 s typical, up to 1.4 s). A page that re-reads after
  a live update gets "unchanged" when nothing it shows changed.
- **Fixes from the first review of the above.** CI's required checks now
  judge the shards with the verifier from the base branch, run none of the
  change's code, and fail when a shard executed no tests, its counts don't
  add up, or it skips tests the base always ran; a required check counts only
  from the CI workflow, never a same-named job elsewhere. A release filed
  while CI runs can't be approved by anyone until Toolroll itself saw CI pass,
  and you're asked only then. A worker that crashes while a removed project is
  still finishing recovers that project's work before anything new starts. A
  deploy waits until the console and the worker have both exited. A worker or
  console that refuses to start again stops `toolroll up` instead of
  restarting forever. A check's final progress is kept until it's saved.


- **Sandboxed commands no longer hang on macOS 26.5.** The fence denies most
  macOS system services and, by default, asked macOS to report each denial; on
  macOS 26.5.2 about one denied lookup in 70 never returned while that report
  was made, so a sandboxed `npm ci`, `npm pack` or any Node program setting up
  DNS could hang forever (a release carry until its 20-minute timeout). Denials
  are now made without the report; nothing the fence allows or denies changed.
- **The console is fast again.** 0.9.76's release-approval setting was read by
  walking a project's whole action ledger once per task row, and every page's
  sidebar runs that list four times, so each page blocked the console for about
  3 seconds (more with tabs open while anything builds). It now reads the
  setting rows through an existing index: pages went from about 2 s to about
  0.4 s on a real database. Sizing build checkouts every half hour no longer
  freezes the console either.
- **A release check's result is always saved.** The release check's streamed
  part lines now carry a tag no Toolroll version misreads as a journey's own
  line; an older console counted them twice, built a progress snapshot it then
  refused, and the refusal stopped the check's log and result from being saved
  (the check read as "unavailable"). A progress update that fails to save can
  no longer stop sealing, and a result that can't be saved says so on the run.
- **A renamed or dropped CI job no longer hides its failure.** Every failed
  attempt on a commit is judged before newer runs replace older ones, so a
  job a newer run renamed or dropped can't erase a test failure from an
  automatic approval. The Windows containment repeat job keeps one name
  whatever its count.
- **Toolroll decides what a Full release check owes.** Before the check runs,
  Toolroll works out from its own record of the last release which parts it
  owes (units, scripted and real-model journeys, upgrades), seals that, and
  tells the check, which runs at least those. Every owed part needs a result,
  whatever the check's report says it selected. CI never stands in for a
  release's unit suite, and a journey or upgrade run that listed nothing it
  ran is no result.
- **Missing evidence is unknown, not clean.** What passed only on a retry is
  sealed in the check's receipt. If a check's report is lost or damaged, its
  retries are unknown and nothing approves itself; the receipt's report and
  inventory files are checked byte for byte. A check that passed only when
  rerun after the approved setup counts as a retry, and the setup rerun only
  happens when the check never started.
- **Merging checks main on GitHub itself.** A release reads main's head and
  compares the branch through GitHub's API, never a local ref, and reads
  main again right before merging. Releases approve themselves only while
  main's branch protection requires branches to be up to date before
  merging; without it, a person's release says which setting to turn on.
  Toolroll only reads that setting.
- **No lazy fetch on any supported git.** Protected Git reads (the release's
  object reader and extraction, project knowledge and learning, the task
  base, release coverage, review screenshots, grants) run through a frozen
  copy of the repository's config on every git version, refuse every
  network transport and are time-bounded, so an include, a partial clone or
  a planted filter can't fetch, run or hang anything. The deployment script
  reads a commit's files with no filter or attribute applied. CI's oldest-git
  lane now tests git 2.41.0 exactly.
- **Main's protection must actually hold.** A release now reads main's whole
  branch protection and rulesets and counts them only when they require
  branches to be up to date, require the release's CI checks, and can't be
  bypassed by the account that merges ("Do not allow bypassing the above
  settings"; no ruleset bypass for a role, team, app or organization admin).
  A person's release names exactly what is missing, and says which new CI
  checks main's protection doesn't require yet.
- **Deployment reads only verified objects, with none of the repository's
  config.** The deployment script hashes the commit and every tree as well
  as every file against their ids, and runs git on a copy of the
  repository's layout with a config of its own, so a corrupted tree, a
  config change mid-read or a custom transport helper can't substitute files
  or fetch anything.
- **An unreadable last release never shrinks a check.** When the last
  release Toolroll recorded can't be verified, the release check doesn't
  run and says so, and the release card's change list reads "couldn't be
  read", instead of acting as if there were no previous release.
- **Setup recovery needs proof the check never started.** The approved setup
  reruns a check only when Toolroll itself found the check's program missing
  before starting it and the shell said exactly that and nothing else. Any
  other failure is the check's own result for a person to judge, and a
  release after a setup rerun says why the first attempt failed.
- **Dispatch and coding handoffs can't be held up by a project's Git
  config.** The worktree binding reads Git's registry as plain files, and the
  handoff's branch read is bounded and runs outside its database
  transactions.
- **A release check that's cut short still leaves its evidence.** Every
  part of the release check (typecheck, build, units, journeys, upgrades)
  now prints its output as it runs, each line tagged with its part (and
  upgrade version), instead of only at the very end. Each part's end is
  recorded with its start time, exit code, signal, timeout and whether it
  was stopped, and a failing upgrade version's own log is printed the moment
  it fails. Release check 3261 was stored as "exit 1" with nothing but its
  header: a signal had ended it, the plane recorded the signal as a plain
  exit 1, and the parts' output was still waiting to be printed. A command
  ended by a signal, or by Toolroll's own shutdown, now says so.
- **No complete result, no pass.** A release's Full check counts only with
  its valid report (carrying that run's secret), a result for every part,
  unit file, journey group and upgrade version it owed, and a successful
  exit. A missing, malformed, cut-short or incomplete report is an error
  ("no result"), never a pass.
- **Failures are classed, and only Toolroll's own infrastructure is rerun.**
  The flat "two flakes" allowance is gone. A failing test, typecheck, build,
  attack test or upgrade is never rerun to pass: fix the branch. A failure
  Toolroll itself confirms as infrastructure (the check never started, the
  worker lost the build, Toolroll's shutdown stopped it, or a GitHub job
  whose runner failed before any of its steps ran) is checked again on the
  same commit under the same approval, at most once per incident and twice
  per commit, with no new approval. An unexplained failure blocks: a
  diagnostic rerun may run, but its pass doesn't erase the failure, so you
  decide. Real-model journeys are counted, never rerun until they pass, and
  one that passed only on a retry is now reported (an automatic approval
  won't approve it). `toolroll release` says which of these happened and
  what to do next, instead of always asking for `--new`.
- **A password that starts with "--" works on the command line.** About one
  minted password in 4096 began with "--", and `toolroll release publish-ok`
  (and other commands) read it as a missing value. A `--token` or
  `--password` value is now always the next argument, `--token=<value>`
  works everywhere, and new passwords, invites and tokens never start with
  "-".
- **CI tests the commit a release trusts.** Every pull-request job now checks
  out the pull request's own head commit, not the merge commit GitHub makes,
  and proves it before building.
- **Git 2.41 or newer is required, and tested.** Toolroll's hardened git reads
  need `git --attr-source`, which arrived in git 2.41. `toolroll up`, `serve`
  and `watch` won't start on an older git, and `toolroll doctor` names it,
  each with the installed and the required version. Git 2.41 to 2.44 has no
  `--no-lazy-fetch`: there Toolroll leaves it out and instead refuses a
  project that is a partial clone for protected reads ("this project is a
  partial clone; protected reads need git 2.45 or newer"), judged from the
  frozen copy of the config git then runs with (never checked, then run),
  and every read still refuses all network protocols.
  Two CI jobs run the git attack and worktree tests on git 2.41 and 2.47, as
  an unprivileged user, fail if any test is skipped, and are now required
  for a release.
- **A release branch must contain main.** CI tests the pull request's own
  commit, so `toolroll release` refuses a branch that doesn't contain main's
  head ("the branch is behind main; update it and push"), at the gate before
  anything is filed and again right before the merge.
- **Tests can't lean on a guessed git identity.** Each test's home tells git
  never to guess a name and email from the host, so a test that commits
  without setting one fails on a Mac just as it would on Linux CI.
- **Two timing-sensitive tests now wait for events.** The read-worker test and
  the watch recovery test no longer fail when a busy machine runs slowly.

## 0.9.76 — 2026-10-28

- **Releases can approve themselves when they're green.** A new per-project
  setting, **Release approval: Ask me / Approve automatically when checks
  pass**, is off by default. Turning it on takes your typed password;
  turning it off takes one click and withdraws every automatic approval not
  yet merged. When it's on, a release task first reads "Checking
  automatically" (`auto-check`), which lets its release check run and
  nothing else. Once GitHub CI and the release check both pass on the exact
  candidate, it approves itself (`auto-green`) and the release continues as
  after your yes. You're told, not asked.
- **What an automatic approval must prove.** Up to two failed attempts per
  CI job, and two failed release-check builds on the same commit, are
  tolerated as flakes. Past that it asks you. The change must touch only
  allowed paths: product code and its tests, test files under `test/`,
  docs, the changelog and a version-only `package.json` bump. Scripts, CI,
  configuration, dependencies, policy files and test helpers (found from the
  tests' own imports) need a person. CI is read again before the deploy, the
  CLI switch, the merge and the tag. Anything not green stops the release,
  withdraws the approval and tells you.
- **A red CI after the merge holds publishing.** No tag, npm publish or
  Homebrew update happens until a person runs
  `toolroll release publish-ok <task>` with their password.
- **Stricter CI verdicts on every release, yours too.** Only checks on the
  exact head count. Required checks must come from GitHub Actions, so
  another app's same-name success can't hide a failure. A newer run of the
  same workflow supersedes its older runs on the commit.
- **Toolroll's own git on agent checkouts runs against a frozen view.**
  Every git command the plane runs on a checkout an agent wrote (staging,
  committing, cleanup, pool refresh, scouts, planners, coding sessions, page
  reads) runs against a private copy of the repository's settings taken
  once. Changes the agent makes to them afterwards are never read.
- **Git settings are denied by default.** Only audited config sections and
  variables pass. Aliases, URL rewrites that reach remote helpers, empty
  filter names and `hook.*` are refused. Writes allow no network transport.
  Local git-lfs installs still work.
- **Writes are bound to the project's recorded repository.** A checkout
  whose `.git` points anywhere else is refused. Before git writes through a
  view, every path it could write is walked for links and hard links. Plane
  git writes on one checkout run one at a time. On git before 2.48, a
  checkout added through the view is pointed at its repository, not at the
  view.
- **A git incident is recorded and you're notified.** A swap seen after git
  ran is logged and raised as an attention notification. The notification
  names the project by Toolroll's own record, never by a path the agent
  chose.
- **`discover --dirty` reads repositories through the same hardened git.**
- Database: schema v136 (unchanged).

## 0.9.75 — 2026-10-27

- **Opening a page only shows it.** Pages no longer run checks, tidy up or
  call out as you open them. Sign-ins, integrations, update checks, storage
  and Codex's tools are checked in the background, and Models, Updates,
  Storage, Pull requests, Tools, Project setup and the GitHub listing show
  their last answer and when it was checked, with a **Check now** button to
  ask again. On a coding session, **Review for shipping** and the changes
  view are buttons, so a link preview or prefetch can't run them. Reading a
  checkout an agent wrote never runs that checkout's own git settings.
- **Reading an agent's checkout can't be raced into running a filter.** Git
  reads the checkout through a private copy of its settings taken once, so a
  filter the agent adds to its git config and `.git/info/attributes` after
  that copy never runs.
- **The task card never contradicts itself.** One answer to "did the
  approved check pass" across the task page, the road, the Tasks list, the
  result page and chat. A check whose saved log can't be read is never
  shown as passed, and a check whose command was approved again since it ran
  says so: "The check command changed since this check; run checks again."
- **Lead-filed runs nest under the lead on Agents → Live.** Runs your own
  lead filed sit under its tile. Once its turn has gone, they stay grouped
  under a quiet "Filed by lead chat" header. The lead's full screen lists
  every task it filed. Only you see what your lead filed.
- **The lead passes asks to a helper instead of answering for them.** "Ask
  Maya to …" now reaches Maya even when she seems to lack a tool or the
  knowledge for it; she says so herself or asks you first.
- **A helper's "can't" reaches whoever asked.** When a helper can't do
  something asked at its desk, its note (or its reason) goes back to the
  person or agent who asked, instead of waiting in an inbox.
- Database: schema v136 (unchanged).

## 0.9.74 — 2026-10-27

- **Agents → Live: every agent and subagent at a glance.** A read-only grid
  of everything running, on desktop and phone: what each agent is doing
  right now, how long it has run and its latest lines. Subagents get their
  own tiles nested under their parent; they appear when they start and show
  Done for 30 seconds before leaving. A quiet agent reads **Needs you** with
  a thin amber outline. Click a tile's title to open it full screen (Escape
  brings you back). Your own lead chats show as lead tiles. Nothing on the
  page acts, and the grid holds still while you look at it. Terminals you
  drive yourself stay off the grid; one line links to Live terminals. Only a
  signed-in browser can read it: tokens are refused.
- **Visiting a page starts nothing.** Opening Chat, a task, a result or a
  project shows the page with a ready composer; your first message starts
  the conversation. A retry or double submit lands in the conversation it
  started. Link previews and prefetches can't start one.
- **A cleaner console.** One status chip everywhere, framed panels on the
  Board, Settings, Knowledge and Projects, and a road on every task (Plan →
  You approve → Build → Checks → Ready) built only from what happened.
  Attempts show as a timeline and warnings as plain notices. Amber now means
  only "waits on you". Built from ReUI's free, MIT-licensed components
  (credited in THIRD_PARTY_NOTICES.md).
- **The old task list is retired.** `/tasks` now opens Work, which gained a
  state filter (`/work?state=`), templates (`/tasks/new?template=`) and keeps
  your draft when a filing is refused.
- **Rerunning a failed release check keeps your approval.**
  `toolroll task regate` queues the same approved commit again instead of
  re-filing it, and `toolroll release` waits for the rerun and uses it. A
  changed commit, scope or approval still refuses.
- Database: schema v136 (each run's "Show commands" answer is kept for the
  live view).

## 0.9.73 — 2026-10-25

- **Carry release approvals when checks aren't sandboxed.** A project whose
  checks run outside the sandbox (like Toolroll's own release project) can
  let later test-only commits carry a release approval:
  `toolroll release unsandboxed-carry on --repo <path> --as <you> --token
  <password>`. It is off by default; only a person turns it on, and it counts
  only for releases approved while it is on. The approval sheet says plainly
  that those later commits will run outside the sandbox without being shown
  to you first. Every other carry rule stays: tests and docs only, the
  400-line, 20-file and 800-line-churn limits, an identical production build,
  and main's open nightly failures. Turning it off, or checks that reach
  further than at the approval, stops carrying.
- **`toolroll release` stops at the gate when the pull request's checks
  fail.** Before it files the release task or asks for your approval, it
  reads the required checks on the exact commit. One that failed or was
  cancelled stops the release with the failing job names, so you aren't
  asked to approve a commit that can't merge. Checks not started or still
  running are named and waited for; if they don't finish within the gate's
  limit (60 minutes, `--limit gate=<min>`), it stops there too. The ci step
  still checks every one again before merging.
- **Chat apps, browsers and password managers are off limits to every
  launch.** Builds, checks, flows, tool servers and coding sessions can't
  read or write where Slack, Telegram, Discord, Teams, WhatsApp, 1Password,
  Bitwarden, or the Chrome, Chromium, Brave, Edge, Arc, Firefox, Zen,
  Vivaldi, Opera, Orion and Safari profiles keep their data, on macOS and
  Linux, under both sandbox versions and in Codex's sandbox. This covers the
  folders by name and by real path, links inside them, and a moved profile
  or config folder named in the environment. No project setting reopens
  them, and those apps' variables (SLACK_, TELEGRAM_, DISCORD_, TEAMS_, OP_,
  BW_, BITWARDENCLI_) are removed from every launch; a tool server keeps the
  secrets it names.
- **`toolroll release` runs Git safely on the release checkout.** The release
  used to run plain Git there, so a setting planted in the checkout's Git
  config (an include, a hook folder, an ssh command, a proxy, a URL rewrite
  and the like) could run a command or send the gh token elsewhere. Now it
  uses the repository and GitHub URL from Toolroll's own records, runs Git,
  gh and ssh by absolute path with a fixed environment, pins HTTPS settings
  on the command line, and allows only the plain settings Git writes itself.
  Any other setting stops the release and names it. The checkout must be a
  project Toolroll records, with a recorded remote.
- **Widening actions take your password.** Setting the permission default to
  Full access, giving a subagent a tool, loosening a tool rule, accepting a
  subagent's suggested looser rule, and adding a trigger that brings in work
  from anyone (GitHub from anyone, mail from any sender, from the Triggers
  panel, a gallery template or a starter kit) now ask for your password (a
  signed-in session does under Passwordless). Narrowing needs none. A chat
  card, import or template can no longer do any of these; it points to the
  page that can.
- **Approving a release from chat shows the whole release first.** A tap
  approves a deploy only through the release card: every signed term and
  release term, one line each (it says so when later test-only commits
  will run outside the sandbox), and the commits since the last release
  Toolroll recorded as merged. Continue sends the terms (as a file where the
  chat app allows), and Approve is bound to exactly what was shown;
  anything changed in between refuses with the new card. It works only in
  your own private chat (Telegram or a Slack direct message); a group,
  someone else's chat, Discord and Teams are refused. Each such approval is
  announced to you, naming the chat app.
- **Network, writes, check access and sandbox settings stay on the typed
  password under Passwordless,** and a test now fails if one moves to the
  ordinary signed-in step-up.
- **Launches don't wait on macOS's "access data from other apps" prompt.**
  Toolroll looks inside other apps' containers only after a 3-second look in
  a separate process shows macOS lets it, so a service run by launchd no
  longer hangs every fenced launch. While macOS is still asking, the
  containers stay denied by name and real path, and the links found by the
  last full look stay denied; a look that fails for any other reason refuses
  the launch.
- **The release check ends itself before its time limit,** stopping the
  parts still running and keeping every log and its report, and a failed
  part's log reaches the run's output as soon as it fails.
- **`toolroll release` rides out short GitHub network timeouts** while a
  step waits, asking again until that step's own limit.
- No database change: the schema stays at v135.

## 0.9.72 — 2026-10-25

- **One approval per release.** A person approves a release once. Later
  commits on the same pull request carry that approval only when every change
  since is unit tests, journey scripts, Markdown under docs/, the README or
  the changelog, within 400 changed lines, 20 files and 800 lines of churn,
  and the production build is byte-for-byte the approved one. Anything else
  asks again, and so does any change after the deploy has started. The
  approval sheet states the release and what asks again; the release summary
  and the squash message list every commit that landed after the approval.
  **Stop carrying later commits** on the task page (or `toolroll release
  revoke`) ends it, and `toolroll release ask-every-commit on` makes a
  project's releases ask for every commit. A release approval expires after
  3 days.
- **Re-checks of a release re-run only what failed.** On the second and later
  release checks, only the failed unit files, journey groups and upgrade
  versions run again, with every test changed since and a short sanity pass.
  A check that can't prove it covered everything counts as failed, and a
  test that disappears or is newly skipped stops carrying.
- **A nightly full check of main.** `toolroll release nightly --repo <path>`
  sets up a daily full check of main (03:00 local by default). A failure
  becomes an attention notice naming what failed, holds re-checks that run
  only part of the suite until a full check passes it again, and a nightly
  that hasn't run for 26 hours says so.
- **Sandboxed checks can start Chromium on macOS.** Playwright's default
  browser (its Chromium headless shell) now starts inside the check sandbox:
  the sandbox may register and look up Chromium's port rendezvous service,
  `org.chromium.Chromium.MachPortRendezvousServer.<pid>`, and nothing else.
  Builds, flows and tool servers don't get this; SECURITY.md says what a
  hostile check could do with it. A project set to **Not sandboxed** only for
  a headless browser check can go back to **Sandboxed** in Settings → Project
  → Check access. Chrome for Testing (`channel: "chromium"`, headed runs)
  still needs **Not sandboxed**.
- **Checks with sign-ins no longer reach your keychain.** Toolroll reads
  Claude Code's and gh's sign-ins from the keychain itself, outside the
  sandbox, and hands the check just those tokens in its environment. A check
  gets Claude's current access token and can't renew it.
- **A wrong password on an approval says "That password didn't match."**
  instead of "not approved: not-an-approver". Someone who isn't an approver
  gets the same answer.
- **Closing a live terminal signals only its own processes.** It stops them
  before it kills them, so a child one starts at that moment can't slip out
  from under the close; each signal goes only to a process still the one it
  saw (same pid, same start); and after the program ends, its terminal's
  name no longer counts as proof, since the device may already be someone
  else's. A process it can't prove is its own is never signalled, and the
  close says it's uncertain (the worktree stays).
- **Only a person approves work.** The lead's token used to approve a task's
  scope and be recorded as its owner's password approval, including on a
  release. Now `task approve` (and `task repair --yes`) with a lead token, or
  any approval made with a remote API token, is refused: "Only a person can
  approve this." Approve on the task page or from your paired chat
  (docs/plans/approval-policy.md, phase 1; the setting that lets the lead
  approve, recorded as the lead's, comes next).
- **Only a person merges by hand.** `task merge` (including `--anyway`) and
  the merge button refuse a lead or API token. A flow's Pull request zone
  merges only after a person's recorded decision; a subagent's approval, or
  a decision from before decisions recorded who made them, waits.
- **Protected work counts only people.** A vote a machine credential left, or
  one with no proof on record, doesn't count as one of the two people, and a
  lead or API token's completion is never the second person. A person can
  mark an already-complete result complete again to release a held push.
- **Releases and deployments need a person's approval with its proof on
  record.** The release gate and `deploy-browser.mjs` (every phase, resumed
  ones included) refuse an approval a lead token made, a mode, a flow, a
  standing order, or an approval with no recorded proof. `toolroll release` proves the
  candidate in its own runtime, and that the checkout is exactly that commit,
  before it runs anything from the candidate's checkout. Paired-chat
  approvals now record their own proof, so they still count. Update the
  plane before running `toolroll release`: an older plane can't say who
  approved, and the release waits.
- Approvals a lead token made before this change are read for what they were:
  they no longer dispatch, and the task asks for a person's approval. Seals
  with no recorded authority stand on nothing. A standing order's firing is
  approved by its own authority (`schedule`), which stands only while its
  approver can still approve in the project.
- Schema v134 and v135 only add columns and tables; `toolroll update` runs
  them in place.

## 0.9.71 — 2026-10-25

- **Sandboxed launches can open a terminal of their own on macOS.** A check
  or build that drives a pseudo-terminal (node-pty, `script`, a test that
  runs a shell) now works inside the sandbox. Only terminals the sandboxed
  process made itself open: Toolroll doesn't turn on the sandbox runtime's
  `allowPty`, which also opens your other open terminals, and it now denies
  reading those by name, which the runtime's baseline allowed. Nothing
  sandboxed can type into a terminal, and every sandboxed launch starts in a
  session of its own, so a console started from your terminal doesn't hand
  it that terminal.
- **Only a build's agent reaches your keychain.** The sandbox runtime lets
  every sandboxed process ask macOS's keychain service, so it could read
  keychain items any program may read (anthropics/sandbox-runtime#755). A
  build's setup and check commands, a project's checks, flows and tool
  servers are now denied it. A build's agent keeps it (Claude Code signs in
  from the keychain), and so does a check whose project gave it
  **sign-ins**, while the instance operator who chose that still is one. The
  sign-ins choice now says it includes Keychain access.

## 0.9.70 — 2026-10-24

- **Every sandbox is now Anthropic's sandbox-runtime.** Builds, their setup
  and check commands, a saved result's checks, flows and project tool servers
  all run in `@anthropic-ai/sandbox-runtime` 0.0.79, the same sandbox Claude
  Code uses: its own code writes the macOS Seatbelt profile and the Linux
  bubblewrap and seccomp command for each launch. Toolroll hands it only a
  short list: its own folders and database are off limits, the build's
  checkout is writable, other tasks' checkouts are read and never written,
  your project's read-deny list, and the run's proxy as the only way out.
  `toolroll doctor` and Settings → Project → Home folder name the engine and
  its version. Codex builds keep Codex's own sandbox with the same rules.
- **Checks that start Chrome don't run sandboxed on macOS yet.** The sandbox
  runtime has no setting for the service Chromium registers at startup, so a
  Playwright or browser check fails inside it. Until a follow-up adds that one
  rule, set such a project's check access to **Not sandboxed** in
  Settings → Project → Check access.
- **Your home folder is readable to new scopes, as in the sandbox runtime.**
  A project hides what it wants back with Settings → Project → **Home
  folder**, or `toolroll project sandbox --repo <p> --read-deny "~/.ssh"`.
  Each approved scope seals its list. Scopes approved before 0.9.70 keep
  hiding your credentials and agent settings, as they were approved.
- **The macOS services a project's builds may also reach** (`--mach`, for Go
  tools that verify TLS through trustd) seal only on a person's password.
  Approval cards and the CLI's scope view say what a scope reads and which
  services it adds.
- **Checks can use your Claude, Codex and GitHub sign-ins again.** The
  "Sandboxed, with model and GitHub sign-ins" level is on: a check reads
  exactly those files, by name, inside its sandbox, never through a link.
- Flows, tool servers started outside a build and interactive Codex coding
  sessions now run in the same sandbox as builds. A machine that can't
  sandbox runs none of them unless an instance operator allowed unconfined
  agents.
- On Linux the sandbox needs bubblewrap, socat and ripgrep; without them
  nothing starts (as before, unless unconfined agents are allowed).
- A result that adds or changes a Git hook or config, editor or Claude
  settings, a shell profile, `.envrc`, `.npmrc` or `.mcp.json` is refused at
  the handoff, with its work kept. Toolroll's own install and the sandbox
  runtime can't be written from inside a sandbox.
- The scout's browser runs outside the sandbox, as an explicit exception: a
  pinned Playwright release installed from a lockfile into Toolroll's own
  folder, with exactly the arguments and environment it was approved with.
- Limits that come with the sandbox runtime: rules are fixed when a launch
  starts, concurrent builds share its temp folder, and on macOS a build can
  read another process's arguments and environment. Write unlocks for
  protected files are gone (the runtime can't grant them).

## 0.9.69 — 2026-10-23

- **Choose how far a project's checks reach.** Settings → Project has a new
  Check access section, and `toolroll project check-access --repo <p>` shows
  or sets the same thing. **Sandboxed** (the default) runs a project's setup
  and check commands in the plane's fence, as before. **Not sandboxed** runs
  them with your full access, as before 0.9.66: for a project whose checks
  must create sandboxes themselves, such as Toolroll's own.
- Widening takes an instance operator with their password typed now (a
  remembered sign-in or a single sign-on recheck doesn't count). Any approver
  for the project can narrow it back. Each change is in the ledger.
- The level is part of what you approve. A scope seals it, the approval card
  says "Checks: not sandboxed", and tasks already approved keep the level
  they were approved with. Each run records the level its checks actually ran
  at, and the result page says when they ran without a sandbox. Later checks
  of a saved result never run wider than that run did. A mode, a grant or a
  chat confirmation can't approve a wider level; only a person's password can.
- **A third level, "Sandboxed, with model and GitHub sign-ins", is built but
  off.** It would let a check read your Claude, Codex and GitHub sign-in files.
  Reading those files safely needs a way to open a file that a running build
  can't redirect partway (Node can't do that yet), so the option is shown
  disabled with the reason. Choosing it is refused, and a level saved before
  runs sandboxed and says so.
- **The fence holds your home configuration by name.** `~/.codex`,
  `~/.config/gh`, `~/.ssh` and the rest are denied whether or not they exist
  when a build starts, so a build can't create one or swap it for a link
  later. The folders above them can't be renamed or made during a build.
- A check's temporary folder on a Mac is now short (under `/private/tmp`), so
  tests that open a unix socket there work inside the fence. Other launches'
  folders stay out of reach.
- With no OS sandbox on the machine and unconfined running allowed, the
  settings page and `project check-access` say checks run without a sandbox,
  whatever level is saved.

## 0.9.68 — 2026-10-23

- **The lead chat is redesigned.** Your messages sit in grey bubbles and the
  lead's replies read as plain text, with code blocks. Its work folds into one
  "Worked …" line, live steps show a spinner and then a check, and anything
  waiting on you carries a "Needs you" chip. The message box is one row that
  grows as you type, with a send arrow (Queue while a reply runs).
- **Comment on a line of a change.** In a result's Changes tab, a pin on any
  line opens a one-line comment. Enter sends it to the lead as its next
  message, naming the file, line and run and quoting the line. The thread
  shows it as a reference, the quoted line, and your words. On a phone the
  result opens as a sheet over the chat.
- **A fenced check can build bundles from the shared dependencies.** On a Mac
  the sandbox let a build look up the linked copy's folder but not list it,
  so esbuild couldn't find node_modules ("could not resolve react"). That one
  folder may now be listed; nothing in it is readable beyond node_modules.
  The console's own browser build also resolves through the checkout's links.
- The release check passes inside the plane's macOS check sandbox: tests that
  need to create a sandbox or watch other processes skip there and still run
  in CI, and the browser journeys' throwaway planes run their agents inside
  the check's own sandbox.
- A Claude build no longer refuses to start when a sandbox around Toolroll
  hides your Claude settings file: it signs in from the keychain as before,
  and a sign-in that needed the file still fails quickly and says so.
- The test suite reads its own home and temp folders, never yours, so it runs
  the same on your machine and inside a check's sandbox. Tests that need a
  socket path shorter than any folder the sandbox allows, and the one browser
  journey that resumes a saved Claude session, skip inside the sandbox and
  still run in CI.
- `toolroll release` no longer stops at merge when GitHub has already deleted
  the merged branch: it looks a few times, 2 seconds apart, before calling the
  delete a failure (0.9.66 and 0.9.67 both stopped there).
- Leaner code, with every feature kept (about 5,600 fewer lines). The
  deprecated team and native session commands are gone, and `chat` and
  `brief` without `--local` refuse when a central profile is saved.

## 0.9.67 — 2026-10-23

- **A project's checks read their own dependencies again.** 0.9.66 began
  running checks in a fenced checkout but left out the grant for the shared
  install the checkout links, so any check that loaded a package failed
  ("could not resolve"). The linked copy is readable again; others stay fenced.
- **Builds that write only their workspace resolve host names again on a
  Mac.** 0.9.66 denied every unix socket to such a build, including the
  system's DNS service, so with an open network nothing resolved (npm, git,
  any fetch failed with "could not resolve host"). The DNS socket is allowed;
  every other socket stays denied.
- 0.9.66 as released to the console, published: its macOS check failed on a
  test whose socket path outgrew macOS's 104-byte limit in the runner's temp
  folder. The test now makes its sockets under /tmp. The browser journeys'
  model stand-ins also keep their call journal where a workspace-only build
  may write, so the release check runs them under the default sandbox.
- `toolroll project network` takes `--open` and `--allowlist` again, and
  reads `--remove <hosts>` and `--local any|none` as values: the shared flag
  parser had refused the first two and read the others as switches.

## 0.9.66 — 2026-10-22 (tagged, not published)

- **The board is live to watch.** A strip of workers sits above the lanes:
  what each is building on this board, its stage and a running clock (or
  offline, or no build here). A card that changes lane slides there, a new one
  drops in, and a worker that picks up work lights up once — all off under
  reduced motion. Building cards show three quiet steps (setting up, writing,
  checking and committing) from the run's own phase, never a percent. On a phone
  the lane sections now use the full width.
- **Builds write only their workspace.** A new per-project setting (Settings →
  Project → Where builds write, `toolroll project writes`), sealed into each
  approval: by default a build writes only its checkout and commit data, the
  project's package caches, its temp folder and its agent's session files —
  never your shell profile, login items, agent settings or the repository's Git
  config and hooks. `anywhere` keeps the old behaviour; approvals from before
  keep it too. Enforced by Seatbelt, bubblewrap and Codex's own profile.
- **Setup and check commands run in the build's fence**, with their own temp
  folder and the project's caches.
- **The plane's Git on a build's checkout runs hardened** (no hooks, fsmonitor
  or submodules) and refuses a checkout whose config names a command.
- **Tool servers start outside the checkout** and never run a file the build
  wrote.
- **A live terminal comes back as its screen.** The server keeps each
  terminal's screen (a headless xterm), so a page that reconnects gets the
  screen, its last 5,000 lines and its modes — a full-screen program like
  Claude Code or Codex redraws whole, never from a raw replay cut mid-sequence.
- **Terminals draw on the GPU** where the browser allows (falling back when it
  doesn't), with Unicode 11 widths for emoji and wide characters.
- **`toolroll release` finishes when GitHub deletes the merged branch
  itself.** A delete that fails because the branch is already gone counts as
  done; one that fails while the branch is still there still stops.
- **`toolroll release` merges a Homebrew tap that runs no checks on a
  change.** It no longer waits out its time limit for checks that will never
  come. Any check run or commit status that does appear is still judged (each
  app on its own), and a tap whose workflows run on pull requests still needs
  its own GitHub Actions run to pass.

## 0.9.65 — 2026-10-22

0.9.64 was tagged but never published: a macOS check failed on Node 24.
0.9.65 is the first published release with everything listed under 0.9.64
below, plus:

- **The release check's upgrade test** skips a tagged release that never
  reached npm, instead of failing to install it.
- **A Linux build's network bridge always fits a socket path.** When the
  plane's own folder is too deep for one, the bridge goes in the system temp
  folder, which a confined Linux build never sees (its `/tmp` is its own).

## 0.9.64 — 2026-10-22

**Upgrading:** builds now reach only the network their approval allows
(below). On a Mac, a project whose tests start a local server needs
**Settings → Project → Network → local services** turned on. A machine with
no OS sandbox (Windows, Linux without bubblewrap) no longer runs builds
unless an instance operator allows it (`toolroll config unconfined-agents`).

- **Builds reach only their approved network.** Each approved task seals
  what its build may reach: the agent's provider, the package registries
  the project uses, and hosts you add in **Settings → Project → Network**
  (or `toolroll project network`). The OS sandbox refuses everything else,
  name lookups included; a result's **Network** row shows what the build
  connected to and what was refused.
- **Agents you can watch.** A light cockpit with each task's agent lanes,
  the live conversation in time order, and real terminals for running
  builds.
- **ACP agents.** OpenCode, Cursor, Cline, Qwen and Goose can build, each
  checked on this machine before it takes work.
- **Passwordless mode.** Signing in is the only password; credential
  changes still ask for it.
- **One page per task and agent**, with Activity, Result and Plan tabs and
  one ⋯ menu.
- **Lead sweeps.** One card and one yes start many isolated tasks, tracked
  in one table.
- **The lead queue.** Messages sent while the lead answers wait their turn.
- **Lead tools on demand**, with prompt caching: smaller, cheaper turns.
- **How it ran.** Every result shows time, turns, tokens and cache use.
- **Signed webhooks become tasks.**
- **Phone keyboard.** Chat and text boxes stay above it; Return writes a
  new line on a phone.
- **A calmer UI**: one button style, theme tokens, status glyphs and a Crew
  rail.
- **`toolroll release` finishes**: a release build is recorded as a commit of
  its own holding exactly the candidate's files; the release now accepts it
  by its files and deploys to it, instead of stopping at the check.
- **Release check** sizes itself to the machine; deploys keep hidden table
  ids and find dependencies behind macOS's temp-folder link.

## 0.9.63 — 2026-10-13

- **Scheduled flows run on their own.** Sign a flow once with limits
  (runs a day, budget, end date); its on-time firings build without a
  person, and the script it runs is checked again when it fires.
- **Secrets in the OS keychain.** Tool keys, the Linear key, Google mail and
  flow secrets move into the macOS Keychain or Linux Secret Service, never
  argv or the database. OAuth tools give each run a short-lived token, never
  the refresh token. Settings shows how each tool's runs get credentials.
- **Builds stay in their own checkout.** A build can't read or write another
  project's or another task's checkout, and a checkout swapped for a link
  is refused at the next launch.
- **Safer cleanup.** Removing finished checkouts runs git with hooks,
  filters and nested-repo config switched off.
- **Attack suite.** Every bypass found in review is a permanent test, run by
  the Quick check whenever sandbox or secrets code changes.
- **Tool secrets stay outside the build.** A broker outside the sandbox
  holds them. Codex refuses tools that carry secrets. Shared dependencies and
  `git gc` work inside the fence.
- **Tighter sandbox.** Builds can no longer rename folders above protected
  paths or inspect other processes' memory; tool servers get only the
  environment they need.
- **Tools with secrets need the macOS sandbox.** A build without it, and
  every build on Linux, leaves those tools out and says why.
- **`toolroll doctor`.** Checks that Toolroll's service holds no key a build
  could read, and lists the steps to fix it. It reads only.
- **Research tools answer every refusal**, even when the service accepts the
  rest with an empty reply.

## 0.9.62 — 2026-10-12

- **Release checks in minutes.** The upgrade path runs on a sample, CI's
  passing run on the exact commit is reused, and the first failure stops it.
- **Storage sweep waits for quiet.** It runs when nothing is building, and
  Settings → Storage says when it last ran and why it waits.
- **Landing proof you can trust.** A task completes on its own only for a
  merged pull request or the project's recorded remote main, never a local
  branch a build could move. Projects added before this need it once: you
  (the owner) or an instance operator's lead runs
  `toolroll repos add <project> --remote <url>`. Until then, their tasks wait
  for you.
- **Cleanup follow-ups.** Only branches Toolroll created are removed, counted
  from when it made them; scout branches stay, and duplicate teardowns merge.
- **Fresh base.** A task with no commits starts from current main; the task
  page shows its base.

## 0.9.61 — 2026-10-12

- **Agents board.** One place to check on running agents: Needs you,
  Working, Stuck, Done and Idle, live on desktop and phone. Agents can ask a
  question mid-run, and you reply from the board.
- **Steer in seconds.** A note reaches a running Claude build within seconds.
  Pause, Resume, and Pause and steer sit beside Stop.
- **Builds run on their own setup.** Your personal Claude hooks, plugins, MCP
  servers and memory no longer load into builds.
- **The sweep can't stop builds.** Storage cleanup runs in its own process
  with a time limit, and never removes what a build is using.
- **Finished work cleans up.** Tasks whose work has landed complete on their
  own, and their checkouts and branches are removed.
- **Release checks test everything since the last release.**

## 0.9.60 — 2026-10-11

- **Steer a running build.** A note now reaches the agent while it works, and
  shows when the agent has read it. Notes it misses go to the next attempt.
- **One inbox for the lead.** Every update, including cancellations, reaches
  the lead through one inbox.
- **Lighter status work.** Status sweeps skip when nothing changed, and
  `--version` and `--help` answer instantly.
- **Signal tokens.** The console's colours and type come from the generated
  Signal design tokens.

## 0.9.59 — 2026-10-10

- **Safer deploys.** A deploy that fails before the swap releases its own
  lock. A stranded lock clears with one guided command.
- **Planning restarts on a new scope.** Changing a task's scope restarts its
  planning. Cancelling a task closes its open questions.

## 0.9.58 — 2026-10-09

- **One token kind.** Personal, lead and coordinator tokens now live in one
  table with one check. Existing tokens keep working.
- **Sessions join the CLI API.** The sessions API is now part of the CLI API.
- **Passwords as tokens warn.** Sending your password as a token still works
  this release but warns. Create a token with `toolroll tokens create`.

## 0.9.57 — 2026-10-09

- **Truthful status.** Finished tasks read Complete everywhere. With checks
  off, criteria read "checked at release" instead of Needs you.
- **No false finish.** Completing or deploying refuses a failed or missing
  check, an unmet criterion, a serious review finding, or missing evidence.
- **Clear revisions.** Revisions are named after their task: -v2, -v3.

## 0.9.56 — 2026-10-09

- **One lead.** Your assistant in the console, on your phone, in chat and in
  the CLI is the same lead. Teammates are now its subagents, with their
  personalities and rules: "ask Rosa to…", or from a flow step.
- **Retiring soon.** The central team service and native coding sessions are
  hidden and warn when used; they are removed next release.
- **Fresh baseline.** New installs start from a baseline schema. Databases
  older than 0.5.0 are asked to update through 0.9.x first.

## 0.9.55 — 2026-10-09

- **One door per route.** Every page's access comes from one table with one
  handler each; pages escape automatically and forms carry CSRF protection.
- **One live stream.** It re-checks your session and project access before
  every update.
- **One-command release.** `toolroll release <branch>` runs a whole release
  after your scope approval and never merges on pending or failed CI.

## 0.9.54 — 2026-10-09

- **One chat core.** Telegram, Slack, Discord and Teams now share one chat
  core, and 70 old chat tables are gone.
- **Nothing to redo.** Chat history and pairings carry over on upgrade.
- **Consent stays put.** An existing approval consent still covers only the
  chat providers it named.

## 0.9.53 — 2026-10-08

- **Fewer features to learn.** Contests, held sessions and fallback chains
  are gone. Routines are now scheduled flows; existing routines migrate,
  paused, and `toolroll routine` points you to flows.
- **Schedule limits hold.** Moving a flow card can't reset its spending or
  single-flight limits.

## 0.9.52 — 2026-10-07

- **Smaller database.** Process logs are compacted after each run, so the
  database file shrinks (one install went from about 116 MB to 26 MB), and
  backups shrink with it. The action ledger is checkpointed automatically.
- **Lighter under the hood.** Update checks read history with bounded memory,
  and live views update without database triggers.
- **Honest release check.** It runs every unit test on 8 workers, and its
  tests check behaviour at runtime instead of reading source text.
- **Webhook alerts keep working.** Legacy Slack and Discord webhooks still
  send this release, with a notice pointing to Chat settings.

## 0.9.51 — 2026-10-07

- **No lockout by username.** Wrong passwords slow the source that sent them,
  not the account. A device you've signed in on always gets through.
- **Guessing stays bounded.** Rotating addresses can't buy more guesses at an
  account, and IPv6 addresses count per /64.
- **Usernames stay private.** Real and made-up names answer the same way,
  even after a flood.

## 0.9.50 — 2026-10-07

- **One route policy table.** Every route's access rules live in one table,
  checked before any handler runs. Undeclared routes are refused, approvals
  are browser-only, and read tokens can't change anything.
- **Server split by area.** The server code now lives in smaller modules.
  No behaviour change for users.

## 0.9.49 — 2026-10-07

- **Tokens keep their limits.** A token's scope and project limits now hold
  on every remote route.
- **Browser login for step-ups.** Approvals and other password step-ups need
  a browser login. OAuth refuses plain HTTP off loopback or your tailnet.
- **Request budgets everywhere.** Budgets cover every remote route, and fake
  account names can't lock anyone out.

## 0.9.48 — 2026-10-07

- **Instant live views.** Changes reach open pages in about 2 ms (was about
  half a second). Idle pages cost the server nothing. A slow connection is
  told to reload instead of freezing.
- **Faster under load.** With 20 people and 50 agents busy, the slowest 1%
  of requests drop from about 17 s to 0.3 s, with no dropped requests. The
  task list now builds off the main thread.
- **`toolroll health`** shows response times, server delay, database waits
  and open live views. Operators get a team load benchmark
  (`scripts/bench-team.mjs`).

## 0.9.47 — 2026-10-07

- **Live tasks.** Task pages update live and show who else is viewing.
- **Last activity.** Running tasks say what the agent did last and when
  ("Ran the tests · 40 s ago"). After 5 minutes of silence they turn amber,
  and they say "Worker offline" when it is.
- **Flow cards** show their task's state: "Building · step 3 of 6",
  "Stuck: …", "Waiting on you".
- **Teammates.** People limited to some projects now get live flows and
  presence.
- **Refresh.** The task list, task pages and home refresh on their own,
  with or without the chat open.
- **One badge.** The Needs-you count is the same everywhere, and says which
  projects it covers.

## 0.9.46 — 2026-10-07

- **Tokens from the terminal.** `toolroll tokens create|list|revoke|rotate`.
  Creating or rotating asks for your password and shows the secret once.
  Tokens can be limited to projects and always expire; rotating never
  extends one. You're warned 7 days and 1 day before expiry.
- **Request limits per token.** Too many requests get a 429 with
  Retry-After. Owners change the limits in the console.
- **`toolroll audit`** and the People page show who did what remotely, with
  which token, and how it went. People see only their own.
- **A real domain, safely.** HSTS only on the https public host. Tokens are
  refused over plain HTTP from outside this machine or your tailnet.
  `toolroll serve check-public` checks the setup; see docs/team-server.md.
- **Agents sign in instead of pasting a token.** OAuth with PKCE and a
  consent screen, short-lived tokens, and reuse detection. Pasted tokens
  still work.
- Still to come: `brief` and `spend` remotely for limited access.

## 0.9.45 — 2026-10-07

- **Your projects, your lists.** People with access to some projects can now
  run `status`, `task list` and `ready` remotely, and their agents' list
  tools, and see and count only those projects. A task waiting on one in
  another project says "waits for a task in another project", with no id,
  and queue position counts only your projects. Owners see exactly what they
  did before.
- Still unavailable remotely for limited access: `brief`, `spend` and
  choosing a task's `--id`.

## 0.9.44 — 2026-10-07

- **Work from your own laptop.** `toolroll connect https://… --token so_…`
  and allowed commands run on the server as you, with the same output and
  exit codes. Approvals, people, policy and anything touching the server's
  files stay in the console and chat.
- **Agents connect over HTTPS.** `claude mcp add --transport http toolroll
  https://<host>/mcp --header "Authorization: Bearer so_…"`. Tools cover only
  that person's projects.
- **Every remote action is on the record**: who, whether it came from the CLI
  or an agent, and the token's name. A revoked token stops on its next call.
  Other projects' tasks and runs answer "not found".
- **For now, people limited to some projects** can't run the commands that
  list across projects (`status`, `task list`) or choose a task's `--id`;
  they're refused rather than shown a partial list. Filtered views are next.
- Still to come: token management in the CLI, rate limits, an audit view, a
  real domain with TLS, and sign-in for agents.

## 0.9.43 — 2026-10-06

- **Approve from chat and the CLI.** A plan waiting on you and a flow's
  approval or choose step get **Approve** and **Send back** buttons in your
  paired Telegram chat, two taps each, recorded like a console decision. Ask
  the lead to "approve X" and it answers with those buttons; your tap is
  still the approval. `toolroll flows card approve <flow> <card>` and
  `toolroll flows card send-back <flow> <card> --note …` do the same from the
  terminal with your login.
- **Chat approval can stay on.** `toolroll chat-approval on|off [--repo <p>]`
  turns approving from chat on for one project or all of them, with your
  password to turn it on; off is instant and off for all really is all. It no
  longer lapses with a weekly mode. Plans that widen permissions, go over a
  cap or touch protected paths still go to the console.
- **Old cards point onward.** A card in a past conversation says where the
  item went and links to it when you can open it.
- Still to come: Slack, Discord and Teams buttons, a Settings screen for chat
  approval, and sending a plan back from chat.

## 0.9.42 — 2026-10-06

- **Zod revamp, waves 3 and 4.** What comes into Toolroll from outside and
  what it reads back from disk now goes through one schema each in
  `src/contracts/`: console forms and JSON, CLI `--json` output, webhook,
  GitHub, Linear, email and form payloads, OAuth replies and tool specs,
  settings, every JSON column in the database, update and recovery journals,
  and evidence files. All of it is read as leniently as before. Replayed
  against real data with 0 differences: 655 runs and 984 evidence folders,
  5,158 database rows, 7 tool connections. Console JSON and CLI `--json` bytes
  are unchanged. Console API and CLI input are partly done; what remains is
  listed in `docs/plans/zod-revamp.md`.
- **Changed on purpose.** Recipe refusals start with the field's path. An
  unknown provider is refused as `provider: unknown provider`, without
  repeating what was typed. A sign-in that answers with an empty token says
  it couldn't be reached instead of crashing. An update journal missing its
  core fields (no release since 0.8.0 writes one) is refused rather than read.

## 0.9.41 — 2026-10-06

- **A read-only PostHog connection works for research.** PostHog adds
  `introspection` to every connection it grants, asked for or not; it only
  lets a connection be checked and reaches no data. Toolroll counted it as
  write access, so research skipped PostHog even after **Reconnect read-only**.
  It now counts as read-only alongside the reads it came with. Nothing is
  requested differently, and a connection that already reconnected read-only
  works without signing in again.

## 0.9.40 — 2026-10-06

- **Confirming a proposal checks the same things the card does, everywhere.**
  The console, a direct request, Telegram and the CLI all ask one check: you
  can act on this chat (with the current provider, model and price), and no
  reply is still running. If the terms changed, the card says to turn chat on
  again and every other way of confirming refuses too, with the same reason.
  A teammate reply that stalls before it starts stops blocking confirms after
  a short limit instead of until a restart.

## 0.9.39 — 2026-10-06

- **Chat is the conversation.** The Chat tab is your conversation with the
  lead, with the box to write in ready. Home (what's running, the counts,
  Catch up) moves to the panel beside it, and behind **Work** on a phone.
  When the projects the lead can reach change and a new conversation starts,
  the previous one stays readable above a line saying so; the lead doesn't
  see it, and its old cards can't be confirmed. Pairing your phone is a
  one-line notice in chat, with the full card in Settings → Chat apps.
- **Team chat shows proposals where they were made.** A teammate's proposed
  action, flow or decision sits under the message that made it, using the
  same card as lead chat, with the same rules about who can act and when.
  Older proposals still show.
- **The release check runs app journeys side by side when there's room.**
  With normal memory pressure the app journeys split into lanes; under
  pressure, or when memory can't be read, they use one lane, and the check
  log says how many and why. `TOOLROLL_E2E_LANES` sets the number.

## 0.9.38 — 2026-10-06

- **The release check is faster.** Its app journeys run in about 8 minutes
  instead of about 12, with no journey or coverage dropped.
- **Lead chat tool steps tell the truth.** A step shows done only when it
  succeeded. A failed step says why in plain words.
- **Telegram decision cards lead with the action.** Decisions, plans, lead
  proposals, flow approvals and flow choices say what to do and what it does
  first. "Nothing changes until you confirm." stays on every proposal, and
  buttons on cards already sent still work.
- **Crew rows say why.** A task that is waiting, failed or needs you shows the
  reason in one line; tap it to read the rest. The whole row still opens the
  task.
- **Dependency updates.** @slack/socket-mode 3.1.0, imapflow 2.2.5,
  nodemailer 10.0.15, mailparser 3.9.36, lucide-react 1.52.0, @xyflow/react
  12.12.0, happy-dom 20.14.5 and tsx 4.23.15. Vitest takes the 4.1.11 security
  patch and stays on 4; version 5 waits for its own migration. `npm audit`
  reports no vulnerabilities.

## 0.9.37 — 2026-10-06

- **Zod revamp, waves 1 and 2 finished.** Every handoff between a model and
  Toolroll, and the context passed between steps, is now one schema each in
  `src/contracts/`: the lead's 51 tools and the 25 MCP gateway tools, the
  scout report, task sizing, reviewer findings, decisions, teammate turns and
  sort answers, the lead's context bundle, project knowledge, memory and
  skills, chat actions and channel callbacks, and the desktop coding handoff,
  context and session record. A model gets the schema as `--json-schema`
  where its harness takes one; a refusal names the field
  (`steps[0].routes[0].goesTo: required`). Everything that was accepted before
  is still accepted: tool calls with extra or loose arguments, model answers
  with nulls or overlong text (clipped as before), saved reports, rows,
  sessions, chat buttons and proposals. Replayed against real saved data
  (scout reports, findings, decisions, 410 scopes and 796 routes, 279 chat
  buttons, every saved flow and card), all of it reads the same.
- **Research can read PostHog.** A research run gets a connected service's
  query tool (PostHog's `exec`) only when the access the service actually
  granted is read-only. Otherwise it skips it and says why on the run and the
  integration, with a **Reconnect read-only** action. Connecting PostHog as
  usual is unchanged, and builds keep every tool. Connections made before this
  release didn't record what was granted, so research skips them until you
  reconnect read-only.
- **A question's recommendation can carry its reason.** `connect: because…`
  now counts as recommending `connect`, instead of failing the question.
- **A Telegram update Toolroll can't read** is logged and answered OK, so
  Telegram doesn't keep resending it. A Slack, Discord or Teams message part
  that can't be read is dropped with its reason instead of retried forever.
- **Rolling back:** flow cards written by 0.9.37 read as empty in 0.9.36, so a
  rollback loses the step outputs of cards still in progress.
- **Scopes, acceptance criteria and sealed routes have one contract.** A task's
  scope (goal, exclusions, touch paths, rubric) and an acceptance criterion are
  described once from the plan contract's own fields (`src/contracts/scope.ts`);
  a sealed agent route, in both versions it has been saved in, with its
  overrides and task size, is one schema (`src/contracts/route.ts`). The shared
  rubric input schema is ready for the lead-tool migration. Every saved scope,
  standing order and sealed route reads and digests exactly as before, so no
  approval changes.
  Nothing new is refused: a scope still names up to 50 paths and a criterion
  still ignores keys it doesn't use. Rubric and route refusals are now
  field-named lines (`acceptance[0].statement over 1,000 bytes`), and a route
  made by a newer Toolroll says so.
- **What a flow's steps hand on has one contract.** A finished zone's
  `{{stage.…}}` words, a card's saved outputs, and what Send to me and Person
  chooses send are each described once (`src/contracts/stage-output.ts`,
  `flow-send.ts`, `flow-card.ts`). Saved cards and sends read exactly as
  before. A build or research task filed after a step whose output was too
  long to pass on now gets that output whole, not just a link to it.
- **Tightened, on purpose.** Saving a flow with a new `{{stage.…}}` that its
  zone doesn't hand on is refused, naming where:
  `stages[2].instructions: stage.research.unknown is not available (Research
  hands on {{stage.research}}, {{stage.research.items}} and
  {{stage.research.report}})`. This covers the canvas, `toolroll flows
  create/edit/import`, the lead and templates. A reference a flow already had
  is never refused, and nothing changes for flows that are only read or run.
  Card outputs and kept sends are saved with a version; ones a newer Toolroll
  wrote are refused rather than misread or overwritten.

## 0.9.36 — 2026-10-06

- **Flows have one contract.** Every kind of zone, step, route, answer,
  option, trigger and the flow file is described once
  (`src/contracts/flow.ts`), and that description is what the lead's
  `propose_flow` is told, what `toolroll flows create/edit/import` and the
  console check, and what `docs/flow-file.schema.json` publishes (now
  generated, so it includes Send to me, Person chooses and `ifReplied`, which
  the hand-written one had missed). A refusal names the field and suggests the
  one meant: `steps[0].routes[0]: unknown key 'to' (did you mean goesTo?)`,
  `zones[2]: unknown key 'onFail' (did you mean ifFails?)`, instead of
  "there's no step called ." Every saved flow, template, starter, kit and
  gallery flow reads exactly as before: the same saved bytes and digests, and
  the same exported files.
- **Tightened, on purpose.** A step, flow file zone, trigger setting or
  `propose_flow` argument with a key its kind doesn't take is refused by name
  rather than silently ignored: `planning` on a Holding step, `remindAfter` on
  a Wait step, `ifFails` on a Sort step (use `ifNotSure`, which it meant) or
  `next` on a Sort or Person chooses step. A sort's `sureAt` is 0.5–99. A flow
  file's zones keep only the words their kind uses when exported, and a file
  or drawing made by a newer Toolroll is refused as such. Messages for flows
  and triggers changed from "Zone Build: …" sentences to path-named lines.

- **Builder handoffs and proofs have one contract.** The handoff a builder
  leaves, its proof and the verification receipt are versioned schemas. Fifteen
  real past runs replay with identical verdicts, receipt bytes and digests.
- **One compact review packet.** `toolroll task review <id> --brief` (or
  `--json`) shows a build's conclusion, changed files, check result, review
  findings by severity, screenshot paths and what to do next, in about 40
  lines and without logs or diffs.
- **PostHog connects in one short step.** Its sign-in now uses PostHog's own
  MCP permission preset instead of listing every permission, which showed a
  75-group permission screen. Sign-in returns are now logged.
- **Tests can't mistake a real process for a fake one.** Fake process IDs in
  tests sit above every platform's limit, and a guard refuses new low ones (a
  Brave tab and a GitHub runner process had made tests fail at random).

## 0.9.35 — 2026-10-05

- **One-click sign-ins ask for every permission a service lists.** Toolroll
  asked for only the first 20, so a service needing one later in its list
  issued a token it then refused (PostHog needs `user:read`, its 140th).
  Reconnect a service that failed its test after signing in.

## 0.9.34 — 2026-10-05

- **Plans have one contract.** The first step of making every handoff robust:
  a plan is described once, and that description is both what the planner is
  told to return and what Toolroll checks. Limits come from one place, so the
  2,000-versus-8,000 mismatch from 0.9.30 can't happen again, and a malformed
  plan's retry quotes the exact field that was wrong.
- **Projects added from the command line show in the console.** `toolroll
  repos add` (you or the lead) admits a project the same way the console's Add
  a project does, and it appears within seconds without a restart. Removing
  works the same way. Every addition is recorded with who made it.
- **Crew rows show when they last changed** ("4m", "2h", "3d").

## 0.9.33 — 2026-10-05

- **A restart never breaks a project's builds.** A project's identity no
  longer includes the disk's device number, which macOS can change at restart.
  Saved project knowledge from before such a change no longer stops a build:
  the build runs without it, and one notice offers to apply it again (Knowledge
  page, or `toolroll knowledge apply`). When it is provably the same repository,
  it carries over by itself.

## 0.9.32 — 2026-10-04

- **Lighter on your computer.** A version bump no longer reinstalls every
  dependency (about 22,000 files each time); it reuses the install. Tests and
  checks remove their temp folders and stop what they started however they
  end, and Toolroll sweeps what's left once a day by itself: old test folders,
  processes a finished run left behind, finished release checkouts, extra
  staged versions and unused installs. Spotlight skips Toolroll's folders.
- **The release check fits the machine.** Each part waits for memory and a
  free model slot (4 real turns at once by default) instead of starting
  everything at once, so a busy computer makes it slower, not failed. Most
  browser journeys now run against a scripted model; real models run when
  model-facing code changes and nightly. A UI-only check went from 9.3 to 5.8
  minutes and from 95 real model turns to none.
- **The lead never goes silent.** A reply that runs past its time ends, says
  it took too long, keeps any proposal it made, and frees the chat for your
  next message.
- **Batch checks.** Projects that check every build can check results that
  finish together once, on a temporary combined commit, and split the batch if
  it fails. Off unless you turn it on for a project.

## 0.9.31 — 2026-10-04

- **Flow templates for your integrations.** Nine new templates put connected
  tools to work: UI inspiration (Mobbin), Metrics digest and Fix the biggest
  drop-off (PostHog), Outage to cause (Better Stack), Figma frame to pull
  request, Worker errors to fix (Cloudflare), Failed deploy to fix (Vercel),
  Linear issues to PRs, and Support to bug fix (Intercom). Error to fix now
  reads stack traces through Sentry. Each card shows its tool's logo and
  whether it's connected; one that isn't offers Connect first. Research steps
  only read, and nothing merges.
- **Templates show their steps.** The unlabeled boxes on each template are
  now a named step strip, like "Find the drop-off → You choose → Build the fix
  → Pull request → Sent to you", with your steps marked.

## 0.9.30 — 2026-10-04

- **Long tasks can be planned.** 0.9.28 let task goals run to 8,000
  characters, but plans still had to fit the goal in 2,000, so every plan for a
  longer task was refused. Plans now take the same limit as the task.

## 0.9.29 — 2026-10-04

- **Tasks filed from the command line get sized too.** `task scope` now sizes
  the task from its goal before the plan is sealed, so work the lead files
  gets the same fast-or-strong model choice as work filed in the console.
- **A reused process ID no longer blocks finishing a release.** Once
  Toolroll has recorded that a process exited, a new program taking its
  number doesn't count as the old one. Leftover process records close when the
  run ends, and a wait that clears by itself says so instead of asking you to
  confirm.
- **Status shows each task once.** A task that is building appears only under
  Building, an approved plan no longer reads as waiting for review, and risky
  routes say "Risky" instead of "routine".

## 0.9.28 — 2026-10-04

- **Each task gets the right model.** When a task is filed, a fast
  classifier on your own subscription sizes it as small, medium or large and
  flags risky work. Small changes build on a fast model with no plan. Large or
  risky ones get your strong models for planning and building. The choice is
  sealed into the plan you approve, with the reason, and you can override it.
  Where a tier has both Claude and Codex, it picks the one with more of its
  plan left. `toolroll spend` shows what each tier took.
- **Nothing gets cut off.** Task goals hold 8,000 characters (up from 2,000),
  notes 4,000 (up from 500) and flow instructions 8,000. Agents are told each
  limit before they write and get one chance to shorten. Anything still over
  is kept whole and linked. Chat messages split instead of cutting.

## 0.9.27 — 2026-10-04

- **Integrations show their real logos.** Every integration has its own mark
  in one style and size, ink when connected and muted otherwise, across Tools,
  Integrations and the Settings home. The marks come from Simple Icons and
  svgl and ship inside Toolroll. Services with no open logo keep a letter
  tile.
- **Research messages explain each example.** After a research step, the chat
  message lists every example: the pattern, why it fits, how it would plug
  in, and its link. Screenshots are numbered to match.

## 0.9.26 — 2026-10-04

- **Connecting a tool goes to the project you see.** On Settings → Tools,
  changing the project switches the page at once. Every button names its
  project ("Connect Mobbin to standing-orders"), and a post from a page that
  showed another project is refused. You can also add a connected service to
  another project in one step.
- **Figma connects through its desktop app.** Figma doesn't let other apps
  sign in to its online server, so Toolroll uses the desktop app's Dev Mode
  server instead, with no key. A Connect that fails now says why right at the
  button.
- **Flow cards move on while builds run.** Moves, triggers and steps run on
  their own 15-second beat, and a finished step moves its card at once.

## 0.9.25 — 2026-10-04

- **Connect by signing in: Mobbin, Figma, PostHog and Better Stack.** Settings
  → Tools has a Connect button for each. You sign in once in the browser; no
  keys.
- **Research can read your connected tools.** A research step gets only their
  reading actions (list, get, search and the like), never anything that
  changes something. With Mobbin connected, UI research looks there first for
  real app screens. Codex research runs are held to the same rule.

## 0.9.24 — 2026-10-04

- **Settings, grouped.** The Settings home puts its tiles under five headings
  (Agents, Automation, Chat apps, Access and rules, System), every tile has an
  icon, and each chat app says how it stands: Gets alerts, Connected, Not set
  up, or Has a problem. The first change from the UI inspiration flow.

## 0.9.23 — 2026-10-04

- After a research step, a flow's message to you now carries that research's
  screenshots. Before, it only looked for a build's.

## 0.9.22 — 2026-10-04

- **Research takes screenshots again.** The research step's browser now runs
  outside the agent's sandbox with Chrome's own sandbox on, reached on a
  private local port. It still opens public pages only. A short check before
  research starts says once, in plain words, if the browser can't start.

## 0.9.21 — 2026-10-03

- **Flows send you what was done.** A new "Send to me" step sends the last
  step's summary, links and pictures to your chat apps. Every template can
  end with one.
- **Flows ask with your own buttons.** A "Choose" step offers 2-4 options you
  name, for example Implement, Remix or Ignore, on Telegram, Slack, Discord,
  Teams and the console. Reply instead to give a note.
- **Research brings back pictures.** A research step can screenshot the
  public pages it visits (and your project's demo, if you set one) and return
  up to 6 examples with links. Later steps can use them all. Its browser and
  web reads reach public addresses only.
- A Build step can work in another project you have access to.

## 0.9.20 — 2026-10-03

- **Scouts deliver again.** Claude scouts hand back their report, or a
  question for you, as structured output. Plan mode no longer swallows the
  report.
- **The morning review stops filing work for things only you can do.**
  Unopened results, questions, plan approvals and holds no longer start an
  investigate-and-fix flow. Anything waiting over 3 days gets one line in the
  review's summary, with a link to Needs you.

## 0.9.19 — 2026-10-03

- A release candidate whose check was rerun on the same commit can be
  deployed; no fresh gate needed.
- Screenshots with results follow their result message and thread under it on
  Slack and Discord, never sent twice.
- A process-cleanup test no longer flakes under load.

## 0.9.18 — 2026-10-03

- **Decide in Telegram.** A ready result's Accept and finish, Request changes
  and Retry now work right in the chat, each confirmed with a second tap. With
  `toolroll mode set … --chat-approve` signed once, you can also approve plans
  and merge pull requests from Telegram. Anything outside the mode's terms
  still links to the console.
- **Screenshots with results, if you want them.** Settings → Notifications →
  Screenshots with results: Off, First one, or Up to 4. On Telegram they
  arrive as photos with a plain caption.

## 0.9.17 — 2026-10-03

- **The lead checks before it promises.** One check covers agents (signed in
  or not), workers, tools and skills, integrations and checks. It won't
  propose work that needs one until it has looked. If something isn't ready,
  it says so with the next step and a link.
- **Replies read like a person wrote them.** On every channel: no headers,
  links with plain labels, no internal ids, and little bold. A reply that
  says it's attaching something has to attach it. Errors are in plain words,
  and you see a 👍 and typing while it works.
- **It knows you and your people.** "What your lead knows about you" is a
  short list you confirm line by line, editable in Settings → Lead. The lead
  also keeps an index of the people, teammates and team chats you work with,
  and looks a person up before answering about them.
- Promises made on Slack, Discord and Teams are delivered there. Long
  Telegram replies split safely.

## 0.9.16 — 2026-10-03

- **Name your lead.** Settings → Lead takes a name and a short persona. The
  lead uses them wherever it speaks.
- **The lead knows who it's talking to.** Every turn it sees your first name,
  today's date, the channel it's on, what needs you, and your projects by name
  with their decisions.
- **It checks before it speaks.** It says what it checked and marks guesses.
  It searches project memory before recommending anything, and it checks an
  integration before promising work that needs it.
- **Questions with buttons.** When it needs an answer, it asks one question
  with tap-to-answer options in the console, Telegram, Slack, Discord and
  Teams.
- **It keeps its promises.** "I'll tell you when the checks pass" is recorded
  and reported once, on the chat where you asked. Corrections become a card
  you confirm, and it remembers them from the next reply.
- Accepting a result that doesn't match its report needs a reason, enforced by
  the server. Every time on a page shows in your time zone.

## 0.9.15 — 2026-10-02

- **Accept finishes the task.** One step, Accept and finish, after the
  evidence. Your own checks come first, and the count updates as you answer.
- **Failures say what failed.** A failed task names the requirement or check
  it missed and suggests what to change, prefilled in Retry. Failed builds get
  a real result page. Builds show "Step 2 of 6" and say when they're stuck.
- **One set of words.** The same state names in the list, task page, result
  page and Crew. Project checks and PR CI are labelled apart, and every time
  shows in your own time zone.
- **Approving says what you allow.** A plain "You're allowing" line sits above
  Approve, your password says what it signs, and Edit plan edits in place.
- **Safer deploys.** An interrupted deploy puts the old service and its coding
  store back.

## 0.9.14 — 2026-10-02

- **Results and failures say what went wrong.** A result whose report doesn't
  match its saved changes says so in its headline and lists each mismatch,
  with its requirements shown as unverified; accepting it asks for a reason. A
  failed task shows its latest attempt's reason in one plain line (or that
  none was recorded), linked to the log, with Retry as its one action.

## 0.9.13 — 2026-10-02

- **One page per result.** Every build's result has one page, titled with its
  task, with exactly one main action: Accept, Run checks, or Request changes.
  A result that can't be accepted says why in one line.

## 0.9.12 — 2026-10-02

- **Approving a plan fits one phone screen.** The plan shows up front in plain
  rows (Goal, Changes, Won't touch, Done when) with one Approve & start, pinned
  to the bottom on phones, and a line saying what happens next. The fine print
  sits under Details.
- **Tasks puts what needs you first.** Waiting work is grouped as Decide,
  Review and Unblock, each with a solid ink chip, and usage folds to one line.
- **Reviewing a result shows the change before Accept.** Each thing you check
  comes with its evidence and Looks right / Not right; Accept says "Accept
  without checks" when they didn't run, and what accepting does.
- **Your lead tells you what it's doing.** A task your lead is handling says
  "Your lead is on it" instead of waiting on you, and short updates from your
  lead arrive in chat.
- **Updates over 0.9.11 work.** Stopping the service no longer leaves the
  coding server's record behind, and a deploy or update that fails after
  stopping it puts the previous version back on its own.

## 0.9.11 — 2026-10-02

- **The Telegram bot always answers.** Replies and notifications go out from
  the service itself, never from inside a build. If it can't answer, it says
  why in plain words, and a session mix-up starts a fresh conversation instead
  of refusing.

## 0.9.10 — 2026-10-02

- **Chat reads like a teammate.** Short messages, outcome first, with real
  choices: Merge or Mark complete, and Look first. Updates within two minutes
  arrive as one message. You're never told about your own actions, release
  checks and replaced tasks stay quiet, and a release sends one "is live" line.
  The Telegram bot is named Toolroll.

## 0.9.9 — 2026-10-02

- **Faster, lighter tests.** The unit suite runs about three times faster
  (the biggest test files are split by area), tests use at most 4 workers,
  and a project's Quick check can be a typecheck plus the tests for the
  changed files.
- **Toolroll cleans up after itself.** When a run ends, it stops what the run
  left running. Tests delete their temp folders, and `toolroll storage clean`
  removes leftovers. Replaced release checks give up their checkouts, and
  kept checkouts drop their dependencies until they're needed.
- **Checkouts share dependencies.** One install per lockfile, linked into
  each checkout: about 1,900 files instead of 20,000, set up in under a second.
- **Every "Needs you" says what it needs, with the button that does it.**
  Anything you can't act on shows as Waiting instead.
- **Finished tasks read Complete everywhere.** Status, the console and chat
  agree, and old "process exit not recorded" entries clear themselves.
- **Updates never hang.** The updater settles leftover records itself, stops
  waiting after 2 minutes otherwise, and says the one command that clears it.
  Release checks now test upgrading from the last three releases.
- **Screenshots stay out of the repository.** Images under `evidence/` are
  left out of commits and show as one line in the review.

## 0.9.8 — 2026-10-01

- **One automatic review per build.** When a build's checks pass (or it
  finishes, with checks Off) in a project with review on, one read-only
  reviewer reads the scope, acceptance and diff and grades each finding HIGH,
  MEDIUM or LOW. Any HIGH sends the task back once, with the findings as its
  note; a HIGH on that revision comes to you. MEDIUM and LOW never block: they
  show on the result as suggested follow-ups. A review that fails or times
  out never blocks: the result reaches you marked Not reviewed. Turn it on or
  off per project in Settings or with `toolroll review on|off --repo <path>`;
  it's on by default under a hands-off mode. Release candidate checks are
  never reviewed.
- **Evidence is kept 1, 7, 14 or 28 days, or forever.** Settings →
  Retention and `toolroll retention set evidence 1d` take any of them. Until
  someone chooses, evidence is kept 28 days: **after upgrading, the daily
  sweep starts removing finished tasks' evidence older than 28 days.** A
  period chosen before stays as it was; one the page no longer offers shows
  as "30 days (custom)".
  Nothing a task still needs is removed: unfinished tasks, results Ready for
  review, anything on hold, live runs and release candidates.
- **A run whose process never started no longer blocks updates.** A spawn
  that fails now settles its own record, and Toolroll settles a finished run's
  leftover record once its processes are provably gone, noting it in the
  ledger. For the rare record that can't be proven either way, an approver
  can run `toolroll run settle <run> --why "<reason>"`; it refuses while
  anything of the run is alive.

## 0.9.7 — 2026-10-01

- **Onboarding without a password or a form.** `toolroll up` prints three
  lines and opens the console already signed in, through a one-time link that
  works once, for ten minutes, from this computer only. The lead turns on by
  itself with the agent that's signed in (Claude Code, else Codex); the old
  setup form moved to Settings → Lead → Advanced. With no agent signed in,
  Chat shows the command to install and sign in, and checks again on its own.
  A short "how it works", a live Plan → Ready timeline on your first task, a
  card for pairing your phone, and a "wrong host" page that says what to run.
- **The task page is one conversation.** The status stays on top; below it
  the plan, the agent's notes and results, questions and your replies, in
  order, ending in a box to message the agent (Build, Plan only, or Just
  answer). Details (scope, attempts, audit) moved to a side panel, or a sheet
  on phones. The Chat home shows who is working now and four counts, and
  Catch up and the Inbox have tabs: Needs you, Ready, Running, All.
- **Checks: quick while building, easy to turn off.** Each project has a
  check level: Quick (the default for new projects), Full or Off, and a task
  can override it ("skip the tests"). With checks Off a result is still
  Ready for review, and says no check ran. Any result can run its checks again or file a task to add tests.
- **A flow gallery, and flows as files.** Flows → New is a gallery of
  templates grouped by what they're for, with new ones for developers
  (Overnight bug bash, Flaky test hunter, Release notes writer, Docs follow
  the code, Error to fix, PR second opinion and more). Export any flow as a
  `.toolroll-flow.json` file and import one from a file or a link, with a
  preview; secrets never leave, and imported triggers start switched off.
- **Several builds at once on one project.** The service builds up to two
  tasks of a project at a time (Settings → Projects, `toolroll project
  concurrency`), within the machine's limit. Stopping the service mid-build
  saves the work and resumes it next time.
- **The lead's housekeeping stays quiet.** An agent acting as your lead gets
  its own credential (`toolroll lead token`); its work pings nobody unless it
  hands something to you. Your own actions never ping you, a replaced task
  reads "Replaced by", and a whole project can be muted.
- **A faster release check.** Flow journeys run in parallel groups, browser
  journeys are rebalanced, and a version-only bump no longer forces every
  test.

## 0.9.6 — 2026-10-01

- **Every task's status, clear at a glance.** One headline from a fixed set
  (Queued, Planning, Needs you, Building, Ready for review, Complete, Failed,
  Stopped) and one plain sentence, the same words on the Tasks list, the task
  page, the result, Crew, the Telegram/Slack/Discord/Teams card and
  `toolroll status`. Checks, the pull request, requirements and saved
  evidence sit underneath as quiet rows. A pull request that couldn't open
  is an amber note with one action, never a red chip beside Complete: red
  now means only Failed. The exact technical reason stays under Details.

## 0.9.5 — 2026-10-01

- **A demo you can feel in 90 seconds.** In `npx toolroll demo`, Chat has a
  scripted lead: ask for anything and it answers with a short plan in a
  sample project; Approve builds it live to Ready with a diff, a passing
  check and a screenshot, then Complete or Request changes. It never calls a
  model, reaches outside or spends. The sandbox folder is now `toolroll-demo-*`.
- **Calmer first impressions.** A result in Chat shows each fact once, in
  plain words ("You check this one: …" instead of criterion and evidence
  terms), and a first start on Linux without process containment says so in
  one sentence instead of a cgroup error.
- **Pull requests open reliably.** Each project's worker now publishes only
  its own project's pull requests, under one permission lookup shared by
  Complete, flows and the publisher. Before, another project's worker could
  give up on a pull request that was actually opened, and a flow could file a
  needless rebuild.

## 0.9.4 — 2026-10-01

- **Flow steps act exactly once.** However many workers advance a
  project's flows at the same time, a card files its task, runs its script
  and posts its update once; a retried card takes the same guarded path.
- **Pull requests from the terminal.** `toolroll task complete <id>
  --pull-request` completes a result and opens its pull request, and
  `toolroll task merge <id>` merges it once checks pass, behind your password.

## 0.9.3 — 2026-10-01

- **Flows never get stuck on a long step output.** A research or build step's
  goal keeps its instructions whole and trims only what was filled in from
  earlier steps (start and end kept, with the full text on the card and given
  to the agent as untrusted context). Instructions too long to fit are refused
  when the flow is saved. A card that couldn't file its work tries again on
  the next pass.

## 0.9.2 — 2026-10-01

- **Flows from a terminal.** `toolroll flows` lists and shows flows (zones
  with their next and failure paths, triggers, recent cards) and sets them
  up under the console's own rules: `create` from a template, a starter flow
  or the lead's step format, `edit`, `trigger add|pause|resume|remove|check`,
  `script save`, `card add` and `archive`. Writes take an approver's
  password (`--as/--token` or the remembered login) and land in the ledger;
  create, edit, archive and trigger add preview until `--yes`. It is in
  `contract --commands` and `skills get operating`.
- **Toolroll reviews its own last day, every morning.** A new plane review
  trigger reads the last 24 hours from the store at 07:30 and makes one card
  per problem worth fixing — failed runs by cause, tasks waiting on a person,
  sign-in and plan-limit pauses, chat delivery failures, Broken integrations,
  failed release checks and worker breakages — with counts, run ids and
  redacted excerpts. A problem that comes back joins its card; a clean day
  adds nothing. The **Morning plane review** starter (Settings → Flows, or
  `toolroll onboard --starter plane-review`) researches each one, builds a fix
  under the usual approvals and opens a pull request; failures wait in
  **Needs a look**. Flow insights show which problems recur.
- **Flows that test Toolroll.** `scripts/flows/real-model-journeys.mjs` runs
  the journeys that use real models (unit tests and CI never do), retrying a
  failure once before calling it real, and `scripts/flows/weekly-upkeep.mjs`
  reports outdated or vulnerable dependencies and new agent CLI versions.
  Both run in a flow's check zone. A Toolroll started inside the agents'
  fence now runs its agents inside that outer fence instead of failing to
  nest a second one.

## 0.9.1 — 2026-09-30

- **Phones show more on a screen.** On a phone the console is about a third
  denser: a row's action sits on its title line, status chips beside the
  name, facts on one line, and times shorten to "16:39", "Yesterday 16:39"
  or "Sep 28" (the full time stays on desktop and on hover). Every tap target
  is still at least 44px and text fields 16px; nothing scrolls sideways at
  320px, and the desktop layout is unchanged.
- **Flows open pull requests, and starter flows are one yes away.** A new
  Pull request zone opens a PR for a card's built result under the project's
  pull request setup, waits for CI, moves on when it passes and takes the
  failure path (naming the failing check) when it fails; it can merge, squash
  by default, only after a person approved the card. The Issues to PRs
  template runs labelled GitHub issues through build, approval, pull request
  and a closing comment. Settings → Flows and `toolroll onboard --starter`
  switch on Fix failing CI, Issues become tasks and Overnight queue; a task's
  "Do this every time…" and chat offer the matching one.

## 0.9.0 — 2026-09-30

- **Chat pings only when you're needed.** In Telegram, Slack, Discord and
  Teams each task is one message, updated in place from filed to Ready (and
  tasks filed within a minute share one). A new message arrives only when
  something needs you: a result Ready for review, a question or approval, a
  failure that needs a decision, a sign-in or plan-limit pause, or a security
  alert. Choose Only when I'm needed (the default) or Every step, and an
  optional evening digest, in Settings → Notifications or with
  `toolroll notifications quiet|all|digest <HH:MM>|digest off`. Delivery
  receipts and the console's activity are unchanged.
- **Complete opens a pull request, and Merge is one step.** Turn on pull
  requests once per project (Projects → Pull requests, or
  `toolroll publish setup`): Toolroll checks the GitHub remote, the default
  branch, `gh` sign-in and push rights, and says what to fix. Complete then
  offers "Complete and open a pull request" beside "Complete only"; the pull
  request opens from the exact completed commit. The task shows the PR link
  and its CI. Green reads Ready to merge with one Merge (behind your
  password; Telegram and Slack link to it), which squashes by default,
  deletes the branch and records the merge commit in the ledger. Red files
  one revision with the failing check's name and a fenced log excerpt, at
  most twice per task, then asks you. "Merge when checks pass" is an
  opt-in project setting.
- **Settings → Integrations: what works, what's broken.** One list of
  Telegram, Slack, Discord, Teams, GitHub, Linear, email, each project's MCP
  tools, monitoring destinations, Claude and Codex. Each says Connected, Not
  set up or Broken, with its last success and last error, what uses it, and
  one action: Set up, Send test, or Fix in plain words. Checks are read-only,
  run in the background and never hold up a page; `toolroll integrations`
  shows the same, and `toolroll status` adds a line when something is broken.

## 0.8.2 — 2026-09-30

- **Task checkouts stop using space nobody wants.** A finished task's clean
  checkout now goes when its task is complete or cancelled (Settings →
  Storage or `toolroll storage cleanup` changes that to 2 days, a week or
  never); its branch always stays. Toolroll's own progress file no longer
  keeps a checkout forever. `toolroll storage clean` and the Clean up button
  preview what goes, what it frees and what stays and why, then remove it;
  a checkout kept for its changes can be discarded on purpose. Every removal
  is in the ledger.
- **Safer recovery.** A failed update no longer moves a healthy database aside
  (only one that can't be read), checks the backup and free space first, and
  puts the database back if the restore fails. `toolroll mcp` exits when its
  database is replaced, so an agent's writes never go to a stale file.
  Cancelling re-reads the update under its lock, `toolroll onboard` removes
  only guide copies it wrote, more agents are recognised as agents, and the
  console never waits on npm.

## 0.8.1 — 2026-09-30

- **Safer `toolroll update`.** A release is accepted only when its signing
  certificate names ap9000/toolroll, its publish workflow and GitHub
  Actions, checked with the Sigstore verifier npm already ships (found from
  npm itself, so a custom npm global folder works too). A failed
  update puts the commands back before stopping the service, stops and
  restarts per-project watch workers with it, restores even when the live
  database can't be copied aside, and keeps the last good update so
  `--rollback` still works after a refused attempt, including for the update
  that brought 0.8.1. The console's update job
  finds pnpm, bun and npm where they are installed; the desktop app is never
  offered npm.
- **Safer `toolroll onboard`.** It adds the main checkout rather than a
  temporary worktree, never adds your home folder, and asks before adding a
  project. Run by an agent, `toolroll up` never prints the password. Login
  advice matches how the install actually signs in, and uses the port `up`
  serves on. A skill you have edited is left alone.
- **Chat opens instantly.** First-run suggestions and the agent sign-in check
  refresh in the background, so a slow network never holds up the page.
  Tapping a suggestion adds to what you typed instead of replacing it.

## 0.8.0 — 2026-09-30

- **Install with your agent.** `toolroll onboard`, run by the agent that
  installed Toolroll, adds the repository as a project, says which agent
  CLIs are signed in, and with `--yes` installs a small marked Toolroll
  skill for Claude Code and Codex so the agent knows how to hand work over,
  wait and review (`--remove` takes it out; a skill you wrote yourself is
  never touched). It prints the MCP line rather than running it and ends
  with a handoff for the person: the console address and where the login is
  saved, never the password. `toolroll up` without a terminal prints that
  handoff instead of opening a browser.
- **A first run that leads to a first result.** Chat and the inbox show three
  plain steps (Agent signed in, Project added, Your first task), each done or
  with one action, until the first Ready result. Until a task exists, Chat
  offers three first tasks: the repository's open GitHub issues, else its
  TODO and FIXME notes, else safe generic ones. A tap only drafts the
  message, and text from issues and notes is kept to what a person can see.
  Settings shows how long the first result took.
- **Calmer secret alerts.** The commit secret scan looks only at lines a
  change adds and skips documented placeholders, so pushes no longer warn
  about keys that were already there or never real. A real hit still blocks
  publication; the alert names the file and line, once per commit, and says
  what to do.
- **`toolroll update`: verified, drained, undoable updates.** Installs the
  new release from the npm registry beside the running one, under npm's own
  signature and attestation check; the installed bytes must be the ones
  downloaded and hashed, and their provenance must name ap9000/toolroll and
  its publish workflow. It lets running work finish (`--when-idle`, the
  default; `--now` refuses while work runs and names it; `--at 03:00`
  waits), stops the service and waits for it to exit, backs up the database
  and coding catalog, rehearses, switches the service and every
  `toolroll`/`standing-orders` on PATH, restarts and health-checks. A failed
  check restores the previous version, database and coding catalog on its
  own, keeping what the new version wrote in a named copy;
  `toolroll update --rollback` goes back later. It refuses while a
  foreground `toolroll up` runs, when a command on PATH is a shim it cannot
  switch, and to an older release without `--allow-downgrade`, and keeps two
  release runtimes. Settings → Updates offers Update now, When idle and
  Tonight (03:00) behind your password, shows the steps live, and a one-time
  What's new card afterwards; while update checks are off it asks npm
  nothing until Check now. The console's update job runs once, for that
  update only. Every update, rollback, refusal and failure is in the ledger.

## 0.7.0 — 2026-09-30

- **Know when a newer Toolroll exists.** Once a day Toolroll makes one
  anonymous request to npm, plus one to GitHub for that release's notes, and
  keeps the answer beside the database; offline it says nothing.
  `toolroll status` adds one line when a newer version exists, the console
  shows a quiet notice you can dismiss per version, and Settings → Updates
  shows this version, the latest and its notes, the command for how you
  installed it, each worker's version, and a switch to turn the check off
  (or set `TOOLROLL_NO_UPDATE_CHECK=1`). A security release (notes with a
  "Security" line or heading) also messages each operator once. A plane
  deployed from a checkout reads as a source install.

## 0.6.0 — 2026-09-30

- **Ink instead of magenta.** The accent for what waits on a person is ink
  by default (#171717 light, #ededed dark), the way Vercel, Linear and
  GitHub work: the console is black, white and grey, and colour is kept for
  status (building, complete, warning, danger). Settings → Appearance
  starts its presets with Ink, Violet and Chart magenta; a colour you chose
  stays.

- **The console feels right under a finger.** Hover effects apply only to a
  mouse or trackpad (no stuck hover after a tap), no tap flash or tap delay
  on phones, link-buttons press like buttons, and one stronger ease-out
  curve. The phone navigation drawer slides in and out from the left,
  dialogs and menus get short entrances and exits (menus from their
  trigger), and everything is a plain fade under reduced motion. The ⌘K
  palette opens instantly.

- **Rename leftovers.** Deploy picks the state folder that holds the
  database; a new watch installs before the old-named one is removed; the
  setup guide still offers to update stale or old-folder instructions.

- **Faster, stricter release checks** (for contributors). `scripts/release-check.mjs`
  runs the unit tests related to a change and the browser journeys only
  when something a page shows changed; `e2e-parallel` retries only failed
  journeys (the whole group when the browser-error check failed), and a
  retry passes only if every first-run failure passed in its report.

- **Releases publish themselves.** Pushing a `v*` tag runs
  `.github/workflows/publish.yml`, which publishes to npm through npm's
  trusted publishing (no token, with provenance) and creates the GitHub
  release; the Homebrew tap follows within six hours.

- **An expired sign-in pauses that agent instead of burning retries.** A run
  that fails because its sign-in or API key no longer works (Claude's expired
  OAuth session or "Please run /login", a revoked key, Codex or Gemini not
  logged in, a 401) is `auth-expired`: no strike, no retry, never a paid
  fallback. Its task goes back to the queue and new work for that provider
  waits while the others keep running. `status`, `ready`, `task show` and the
  console say "Claude needs you to sign in again" and what to run, and every
  connected channel gets one message per incident. The pause lifts when a run
  or sign-in check on that provider works, or with **Resume** in the console
  or `toolroll providers resume <provider>`; one short message says how many
  tasks resumed.

- **An agent that stops before its handoff keeps its work.** Every builder,
  revision and repair prompt now says the agent runs headless (foreground
  commands only, no background-and-wait, wakeups or loops; hand off before
  stopping), and claude runs start with `--disallowedTools
  ScheduleWakeup,CronCreate,Monitor`. When an attempt ends with changes but no
  handoff, its own session is resumed in the same worktree with a short turn
  to finish and hand off. Its changes are saved as a patch in the run's
  evidence folder first; when the session cannot be resumed they become a
  work-in-progress commit on the branch the next attempt continues from, and
  a retry never resets that work. The failure reads "The agent stopped before
  handing off; its work was kept and it is being resumed". A handoff and a
  passing check are still required for success.

- **Sign-in pauses and kept work, follow-ups.** Fallback entries, attended
  continuations and resumed race lanes on a paused provider now wait (with the
  same one-trial-every-10-minutes) instead of failing, and the Tasks list
  shows every task the gate holds as waiting for a sign-in — planners and
  tasks on a configured or pinned provider included. A retry now actually
  inherits unhanded work (its admission refused it before); an attempt that
  finds a kept work-in-progress commit already complete and hands off with a
  clean tree succeeds; and once a later attempt fails some other way, the
  saved tree can be reset.

## 0.5.0 on npm as toolroll — 2026-09-30

The first `toolroll` package, published from the rename (PR 105). It carries the 0.5.0 notes below plus:

- **Toolroll under the hood.** The internal names follow the product name;
  every existing install, database, branch and integration keeps working, and
  nothing is moved. The npm package is `toolroll` (both the `toolroll` and
  `standing-orders` commands remain). A fresh install keeps its state in
  `~/.config/toolroll`, `~/.toolroll` and `~/.cache/toolroll`; a folder that
  already exists under `standing-orders` (or `nightorders`) keeps being used
  until one exists under the new name. Every `STANDING_ORDERS_*` variable has
  a `TOOLROLL_*` twin that wins when both are set; the old name still works
  alone, and processes Toolroll starts get both. New task branches are
  `toolroll/<id>`; `standing-orders/<id>` branches stay the plane's own (a
  retry reuses one, project delete, races, publication grants and coding
  handoffs recognise both). Watches install as `com.toolroll.watch.*`, and
  installing, stopping or removing one also finds, stops and removes the same
  repo's `com.standing-orders.watch.*` job. The skill folder is
  `.claude/skills/toolroll`; a managed `standing-orders` copy is replaced on
  install. Slack buttons send `toolroll_*` action ids and still accept
  `standing_orders_*` ones on older messages. Hash and digest inputs, the
  ledger genesis and stored format ids are unchanged, so existing data
  verifies.
  **Breaking for monitoring:** Prometheus metrics are renamed from
  `standing_orders_*` to `toolroll_*` (for example
  `toolroll_ledger_chain_ok`), and OTLP traces report `service.name` and the
  instrumentation scope as `toolroll`; the monitoring webhook `user-agent` is
  `toolroll/<version>`, and the MCP server and client name is `toolroll`.
  Update dashboards, alerts and collector filters. Span attribute keys
  (`standing_orders.*`) and the audit webhook's signature header are unchanged.

- **Retention settings.** An instance operator chooses how long run
  evidence and logs, finished checkout records, chat messages and
  notifications are kept (forever until chosen), on Settings → Retention or
  with `standing-orders retention show|set|preview`. Changes take the
  password and are in the action ledger. The worker sweeps once a day and
  writes one ledger entry saying what it removed and about how much space it
  freed. The ledger, unfinished tasks, results not yet completed and anything
  on hold are never removed; removed evidence says so instead of looking
  damaged.

- **Delete a project.** An instance operator can remove everything Standing
  Orders holds for a project: its tasks and their versions, runs and their
  evidence, the checkouts and `standing-orders/` branches it made, chats,
  flows and cards, teammates, budgets, settings and knowledge. Settings →
  Project asks for the project's name, then shows exactly what goes and
  asks for the password; `standing-orders project delete --repo <path>`
  previews and `--yes` deletes. Nothing is deleted while any of the
  project's work is running. The repository, its working copy and its own
  branches are never touched, other projects keep their rows, and the ledger
  keeps every entry (the chain still verifies) and gains one saying who
  deleted what. No undo; no schema change.

- **Organisation policy.** Settings → Policy (and `standing-orders policy
  show|set`) sets which providers and models may run, which project tools
  agents may use, and the highest permission level anything runs with
  (safe, standard or escalated). Saving takes your password; each change is
  in the action ledger, before → after, and the page shows that history.
  Scope approval, the tick and the last check before a build, fallback
  entries, race lanes, attended sessions, the lead and project chats,
  teammates and flow steps all obey it and say which rule stopped them.
  New filings are lowered to the ceiling; work approved above it runs
  lowered (the ledger says so), attended sessions are refused, and a
  provider with no setting that low (Codex at Safe) is refused.

- **Cost guardrails.** Work on a subscription (a Claude or Codex sign-in)
  counts as $0: what binds it is the plan's usage windows, which Tasks now
  shows as tiles (Claude's 5-hour and weekly windows as Claude reports them
  on every turn, Codex's as its app server answers every five minutes), each
  with when it resets, amber from 80 % and red when used up. How work is
  billed follows what the CLI actually did (Claude's key source on each run,
  Codex's account), not only the setting. Work billed to an API key is
  priced: what the provider reported, or its tokens at the model's price in
  Settings → Models (the provider's highest listed price when the model
  isn't listed), frozen when the run settles; key work that can't be priced
  at all waits under a budget until prices are loaded. The Spend page
  (and `standing-orders spend`) shows each month by project, person,
  teammate and model, with a CSV. Monthly budgets for the whole
  installation, a project, a person or an AI teammate alert at 50, 80 and
  100 % (once each, again after a change; a person's budget to that person,
  on Telegram too) and, unless set to alert only, stop API work at 100 %:
  queued tasks, fallbacks, resumed races, continuations, repair turns, key
  chats and flow sorts wait (the task page says why), and a Claude run's cap
  shrinks to what's left. Budgets and their limits also show as tiles on
  Tasks, are set on the Spend page or with `standing-orders budget`, with a
  step-up, and every change is in the ledger. Schema 105.

- **Stream it out.** Settings → Monitoring sends what Standing Orders does
  to the tools a company already watches. The audit stream delivers every
  sealed ledger entry, in order and at least once (retried, never skipped),
  to a webhook, each request signed with a secret shown once
  (`x-standing-orders-signature: t=…,v1=<HMAC-SHA256 of "t.body">`), and/or
  a folder of JSON Lines files; each batch carries the chain head, so the
  receiver keeps its own copy of the checkpoints. Traces send each run as an
  OpenTelemetry span (OTLP over HTTP) under its task's trace: timings,
  model, tokens and cost, never a prompt or code. `/metrics` serves
  Prometheus metrics to an instance operator's API token.
  `standing-orders monitoring` shows how each destination is doing.
  Schema 104.

- **Storage kept in check.** Standing Orders used to keep every build
  checkout and every staged release forever (78 GB here after a week). Now
  the worker removes a finished task's clean checkout two days after it was
  let go (a result marked complete, or a release candidate, a week after,
  since a deploy installs the build in its checkout). Its branch and commits stay; a checkout with
  anybody's changes, or commits on no branch, is never touched, nor is
  anything an unfinished or unplaced task works on. Each removal is in the
  action ledger. A deploy keeps the release it installed, the one before,
  the newest few and any a service or the CLI runs from; older ones go with
  the database backups they hold. `standing-orders storage` shows where
  the disk goes.

- **Audit you can prove.** The action ledger is now a hash chain: each entry
  is sealed with the one before it, and the ledger page (or `ledger verify`)
  says whether it still verifies, or the first entry that was changed,
  removed or added. Instance operators make checkpoints to copy off the
  machine (`ledger checkpoint`); `ledger verify --checkpoint` compares one,
  and is what proves history before it wasn't rewritten.
  Every task has an evidence pack, as a printable page and JSON: who filed
  it, the approved terms and approvers, the rules in force, agents and
  cost, changed files, checks, completion, publication and its sealed
  ledger entries (`task evidence <id>`). The ledger page's Audit export (or
  `ledger export --from --to`) downloads a date range with a pack for each
  task. AI teammates' tool calls (and who approved or undid them) and new
  coordinators are in the ledger now too. Schema 103.

- **Separation of duties.** Every task records who filed it (the person, or
  the person a coordinator acts for). Settings → Approval rules (or
  `project rules`) lets an instance operator turn on, per project,
  "someone other than the requester approves" and protected work: the whole
  project, or paths like `infra/**`, need two different people to approve
  the same scope ("1 of 2" until the second; a changed scope starts over),
  and never an operating mode, a routine, a watched run or an AI teammate.
  Whoever wrote the scope or made a standing order counts as a requester,
  and a result whose actual diff reaches protected files on a one-person
  approval completes only by someone else. Everything is off until a
  project turns it on. Schema 102.

- **Sessions and API tokens.** Settings → Sessions & tokens lists where
  you're signed in and signs any of it out; sessions now survive a restart.
  API tokens (read, or act as you, never approve) replace passwords on
  requests for scripts and CI, expire in 30 to 365 days, are shown once and
  named in the ledger on every request. Coordinator credentials expire (90
  days unless `--days`), and runner tokens a year after registering.
  Schema 101.

- **Sign in with your identity provider.** Settings → Sign-in connects Okta,
  Microsoft Entra, Google or any OpenID Connect provider. People sign in
  there; their groups make their account and set its role (Operator or
  Viewer) and projects again at each sign-in. Approvals are confirmed by
  that sign-in (within ten minutes, or "Confirm with …"), not a password.
  Passwords can be kept for instance operators only, as a way in if the
  provider is down, and an existing account can be linked. Schema 100.

- **Hardening for teams.** Five wrong passwords lock a name for 15 minutes,
  on every road a password takes (signing in, a request, a step-up), and one
  address guessing across names runs out of tries. The action ledger now
  records sign-ins and policy changes with what changed (the permission
  default "Auto → Full access", a teammate's tool rules, an agent choice, an
  operating mode), and shows installation events to instance operators. A
  person's coordinators end with their standing. `/healthz` answers a probe,
  errors are always logged (`STANDING_ORDERS_LOG_FORMAT=json` for JSON
  lines), and more key shapes (Stripe, Google, GitLab, Telegram and Discord
  tokens, passwords in URLs) are blanked. Schema 99.

- **One look on every page.** Board, Inbox, Next, Done, System, Portfolio,
  Code and Settings → Tools now sit in the same workspace as everything else,
  with the same navigation and search. Live pages (System, Activity) refresh
  themselves inside it without disturbing a form you're filling in. Sign-in,
  invites, error pages and "not found" share the look too, and a one-time
  secret (a worker token, an invite link, a pairing code) gets a focused page
  in the same style, still with no script on it.

- **Connect a service with one click.** Stripe, Notion, Linear, Sentry, Jira,
  Intercom, Attio and ten more connect by signing in on the service's own
  page: no key to copy. The sign-in stays in the tool's secrets file and is
  renewed before it runs out. A starter kit's Connect also lets its teammate
  use the tool. The lead points you to the right tile instead of asking for a
  key.

- **Starter kits.** Support desk, Bug triage, Sales follow-up and Ops
  requests each set up a teammate, the flow it works and its buttons in one
  click. The kit's page lists what's left (email, the tools it uses) and
  **Try it** puts a sample card in front of the teammate so you see it work.
  The lead can set one up too.

- **Smoother page changes.** Moving between pages fades the old one out
  before the new one arrives, so text never overlaps mid-change, and the
  sidebar holds still.

- **Telegram pushes your messages.** With a public hooks address, Telegram
  delivers each message and tap to Standing Orders the moment you send it,
  signed with a secret, instead of Standing Orders asking for them. No other
  program can take your bot's messages meanwhile, and "Conflict" no longer
  fills the log when one tries.

- **A weekly report per teammate, and undo.** Every Monday its manager gets the
  week: what it did, its tool calls, what its turns cost, and what you
  overrode, each linked. Name an action's opposite (remove_label for
  add_label) and its receipts get an Undo that calls it with the same input,
  as you.

- **Message a teammate by name, and give it routines.** "@maya where's order
  2201?" in Telegram, Slack, Discord or Teams lands on Maya's desk, and the
  answer comes back to you there. Routines ("weekdays 09:00: look up
  yesterday's refunds") put a card on its desk on a schedule and report to
  its manager. A code change it's asked for is filed as an ordinary task
  under your approvals.

- **Teammates remember, and learn from you.** Each teammate keeps a memory:
  what you tell it, and short facts it keeps from the cards it works, read
  back when a later card is about the same thing. Search, edit or forget any
  of it. Approve the same kind of call five times in a row and it suggests
  the rule that lets it act alone; one tap accepts.

- **Teammates that act.** Let a teammate use your project's tools (a shop, a
  CRM, a mailbox) with a rule for each action: do it, do it up to a limit,
  ask first, or never. An ask-first call reaches you on the card and in your
  chat app exactly as it would be made; Approve makes that call, Deny doesn't.
  Every call is a receipt on the card and the teammate's page, and the lead
  can change a rule from plain words.

- **AI teammates.** Agents with a soul file you write (who they are, how they
  write, what they decide alone, what they ask first, what they never do)
  decide "Person decides" zones and handle their own zones, write replies,
  move cards on, and bring you what their rules say to ask about, in your chat
  app under their own name. A note for this week, a daily summary, a pause
  button, and templates for support, sales, ops and triage. Answer a
  teammate's question with a tap, or in your own words, in Telegram, Slack,
  Discord or Teams.

- **Wait for replies.** A Wait zone after a Send email zone waits for the
  person to answer. Their reply moves the card on and joins its discussion;
  with none in time, the card takes its no-reply path, like a nudge that stays
  in the same thread. Only replies from people the card wrote to count.

- **Time limits.** Any zone can remind whoever a card is waiting on after a
  while, and Holding and decision zones can move it on. New templates: Reply
  and follow up, and Decisions that don't stall.

- **Send-backs are planned again.** Sending a result back with a note has the
  planner update the plan with it; a note asking for more becomes a change
  you see and approve before anything builds.

## 0.5.0 — 2026-09-25

Flows: your process drawn as zones that cards move through, with agents doing
the work and people deciding.

- **Canvas and chat.** Draw flows on a canvas or describe them to the lead;
  every change is a card you confirm. Templates for coding, research, issue
  triage, spam filtering, lead, effort and exception routing, and email replies.
- **Triggers.** Buttons (and public forms), schedules, GitHub, Linear, other
  flows and webhooks start cards on their own.
- **People.** Owners, followers, @mentions, and a flow owner whom decisions
  go to, in their chat app.
- **Steps with and without AI.** Build and Research tasks; scripts with no AI;
  **Sort** with Jev (TypeSafe's decision model, through OpenRouter); **Draft**
  with Claude; web requests with secrets kept to headers; email through your
  own mail server; any of a project's MCP tools; updates to the GitHub or
  Linear issue a card came from.
- **Decisions from your phone.** Telegram, Slack, Discord and Teams
  messages carry the draft with Approve, Edit and Send back.
- **Email in.** An Email inbox trigger turns new mail into cards (IMAP, or
  a Google account signed in with Google), and replies to the sender stay
  in the thread. Automatic replies and your own mail never become cards.
- **Code in flows.** Scripts in Python, Node or shell (or a file in the
  project) get the card as data; what they print is passed on, a `goto:` line
  picks the next zone, saved secrets arrive as variables, and a schedule can
  run a script to make a card of each item it prints.
- **Chat in.** A Slack, Discord or Teams channel, or a Telegram group, feeds
  a flow after `flow 12` in it: each message is a card, replies in its thread
  join the discussion, and an Update zone answers in that thread.
- **Live canvas.** A flow open in several browsers changes in all of them
  the moment a card moves, and shows who else has it open and which card
  they're looking at.
- **Insights.** Where each flow breaks, how scripts do, how well sorting
  sorts, and every step's log.
- **Linux.** A one-command installer, and Claude and Gemini agents fenced
  with bubblewrap the way Seatbelt fences them on macOS.
- **First look.** `demo` now includes two flows mid-flight, and an empty
  Flows page offers a working example.
- **Settings.** An Email section, and "Check again" that really tests an
  API key.

Schema 90: the database upgrades itself on first start.
