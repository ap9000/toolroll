# The Toolroll iPhone app

The Toolroll iPhone app keeps an eye on your Toolroll from your pocket. It shows what needs you, lets you read plans,
steps and changes (diffs included), lets you watch agents work live, and lets you talk to your lead. Decisions stay
deliberate: talking to the lead never approves anything, and when a screen asks for a decision the phone can't make,
Handoff offers that exact page in Toolroll on your Mac.

## Talking to the lead

The **Lead** tab is your lead conversation, the same one Chat shows on your Mac. Pick the conversation from the title
at the top: the lead's own, or a task's (**Ask Lead** on a task opens that task's). Type, tap Send, and watch the reply
being written. Messages you send from the phone wait in the same queue as the ones you send from your Mac, so
nothing gets ahead of anything else.

**New Conversation** in the title menu starts fresh in the same place. The previous conversation moves to **Earlier**
with its words kept, and opens read only. The same action is **New conversation** in Chat on the web and
**New Conversation** (⇧⌘N) on the Mac.

- **Approvers only.** A viewer sees that the lead talks with approvers.
- **Photos and files.** Tap **+** in the message box to attach photos (from your library or the camera), screenshots,
  pasted images, PDFs, or text, Markdown, JSON and log files: up to 4 photos and 3 files a message. Photos are resized
  and their details (such as where they were taken) removed before they leave the phone; a PDF also sends its first
  4 pages as pictures, since the lead reads images. Your Mac checks every file again and refuses one that carries a
  password or key. Images the lead shows you (result screenshots) open full screen; files open in Quick Look.
- **Cards** the lead suggests show what they would do. The ones your Mac allows from a phone (a new task, a pause, a
  stop, putting a task away, and others that can be undone) have a button that confirms them as your tap; a Stop card
  asks first. A plan approval, a result acceptance or a resume shows your Mac's own terms beside the card and asks for
  your passkey. Everything else offers **Open task** and **Open on your Mac**. **Dismiss** puts a card away.
- **Nothing sends by itself.** A message goes only when you send it: tap Send, or press ⌘↵ while typing with a
  keyboard. If your Mac can't be reached, what you type stays as a draft until you send it. A send
  that may not have arrived is retried safely: your Mac never takes the same message twice.
- **Limits.** Up to 2,000 characters a message. Anything that looks like a password or key is refused and not saved.
  A phone can send 6 messages a minute and 60 an hour.
- **Membership chat.** The phone talks to the lead through your Claude or Codex membership. If chat on your Mac uses
  an API key, chat from the phone stays off, so it can't spend your API budget.

The lead treats messages from the phone as its own work. It can draft suggestions, but it can't approve, accept, land,
ship or resume anything for you. Removing the phone in Settings → Phone stops anything it sent that hasn't run yet.

## Lead effort

In Settings → Lead, choose All projects or one project, tap Lead and choose a model. Effort appears when the
model offers levels. Auto uses the usual setting. If a level disappears, the Lead uses Auto until it returns.

`models.read.v1` includes `efforts` on Lead options and the selected `effort` or `effortUnavailable` on the role.
The phone includes the same optional `effort` in the `policy/models` passkey challenge and `models.set.v1`.
A listed level sets it and `auto` clears it. Omission keeps it only for the same provider and model.
Older Macs omit the list, so the phone omits the picker and the field.

## Starting work and sending it back

**New task** (the pencil at the top of Work) files a task on your Mac, as New task there does: pick the project, say what
should change (and any details), and choose whether the agent reads the code before planning; without it, your words
are the plan you approve. You can start from a GitHub issue or pull request instead: your Mac reads the link with its
own `gh` and shows it to you first, and its text is the plan you approve. Text that looks like a password or key is
refused, typed or linked. Nothing is built until you approve the task's plan.

In a result's changes, tap a line to comment on it. **Send back** sends your comments (and an optional note) to your Mac
as one revision of the task, which plans afresh and waits for your approval. You can comment only on a task's current
result. Comments stay on the phone until you tap Send back, and they're forgotten when the app quits.

Both are for approvers, and follow the chat limits: 6 a minute and 60 an hour per phone. If your Mac didn't confirm a
tap, tap again on the same screen: your Mac remembers each tap for as long as the phone is paired and never files it
twice.

Changes show with syntax colours and the changed words marked. Long stretches of unchanged lines fold away; tap to show
them. A large file arrives in parts as you read.

Notifications aren't built yet. Open the app to check what needs you.

## Approving a release

A release waiting for you shows your Mac's release card: the commit, the pull request, GitHub CI, what approving does,
and the changes (tap **Changes**). **Approve release** always asks for your passkey for that exact release, never the
unlocked window. If the release changed while you were reading (CI finished, a new commit), nothing is approved and the
card shows the new state. Behind it are two calls: `release.card` reads the card and its digest, and `release.approve`
approves through the same check the release sheet on your Mac uses. Each passkey challenge is tied to the exact card it
was issued for, so a tap made while one card showed can't approve a card that changed after. A Mac without them (no `release.v1` in
`device.hello`) says **Update Toolroll on your Mac to approve releases here**. If the card can't be read, **Try again**
reads it once more.

## On iPad

The same app runs on iPad. In a full-screen window, a Stage Manager window or the wider side of Split View, Work and
your Lead conversations sit in a sidebar, and the task, its changes or the conversation open beside them. In Slide
Over or a narrow split it looks like the iPhone. Everything works as on the iPhone; only the layout differs.

The app says "iPad" on an iPad wherever it talks about the device itself ("Save a passkey on this iPad"); the Mac's own
labels (Settings → Phone, **Pair an iPhone**) keep their names. The app opens one window: every window would share one
connection, one unlock and one approvals window per Mac, so a second window could show or act for a Mac the first one
just left.

With a keyboard: **⌘N** new task, **⌘K** jump to a task, conversation or Mac, **⌘1**–**⌘4** Needs you, Running, Done,
All, **⇧⌘L** the Lead, **⇧⌘M** All Macs, **⌘R** refresh, **⌘,** Settings, and **⌘↵** sends a message. Drag photos or
files onto the conversation to attach them; they go through the same checks as **+**, and nothing is sent until you
send it (tap Send, or ⌘↵). No shortcut approves anything: approvals always take the passkey sheet.

## Several Macs

You can pair the app with more than one Mac (up to 8): **Settings → Pair another Mac**, or the Mac's name at the top
of Work. Each Mac keeps its own keys, saved work, drafts, attachments and passkey, and the app talks to one Mac at a
time: whatever you approve, send or attach goes to the Mac on screen, never another. Switching Macs locks approvals on
the Mac you left.

- **Switch** from the Mac's name at the top of Work (or the iPad's sidebar).
- **All Macs** shows how many things need you on each Mac and what they are. It only reads: tapping a task switches to
  its Mac and opens it there.
- **Remove** one Mac in Settings → Macs (**…**). Only that Mac's keys and saved work leave this iPhone; the others stay
  paired.

Pairing a Mac you already paired replaces that Mac's pairing. If you used the app before it could keep several Macs,
your pairing carries over by itself.

### Move a Direct Chat between Macs

You can pair Macs without an iPhone. Both Macs must run a version that supports Mac moves. Keep them awake and Toolroll running.

1. On the receiving Mac, open the workspace menu → **Devices → Receive chats**. Turn on device access under **Settings → Phone**. Choose **Get pairing code**, enter your Toolroll password, then expand **Pair a Mac or copy the code**. Keep the code private.
2. On the sending Mac, open **Devices → Add Mac**, paste the code and choose **Connect**.
3. Compare the codes. On the receiving Mac, choose one project and confirm **Allow moves and automatic starts**. This permits the sender to transfer Git changes, run agents using your account and read and reply to chats it transfers. Protected projects are excluded. To receive in the other direction, pair in reverse.
4. In the original Direct Chat, choose **Move chat to Mac → Review move**. Check the project, files, base commit and agent. Choose **Move and continue**. The original becomes read-only and the receiving Mac starts a fresh session. Use **Refresh** for new replies and **Send** to follow up.

Both Macs need the same project name, base commit, agent and model. Pause Turbo on the receiving project. Finish running replies, clear queued messages and close the terminal before moving. If delivery is interrupted, reopen the original chat and choose **Open on paired Mac** with the same pairing. Retry checks the saved receipt before launching. Keep both the original and its pairing until the move succeeds. The original does not unlock automatically.

**Devices** shows the route at the last check. Toolroll prefers a direct connection over LAN or Tailscale and can use the existing encrypted relay when enabled. No additional server is required. Use **Disconnect → Revoke access** or remove the device on the receiving Mac under **Settings → Phone**. Forgetting locally only deletes the sending Mac’s keys. Revoke Mac pairings before downgrading to an older version.

### Move from iPhone

Pair both Macs with this iPhone. On the receiving Mac, connect the same project at the same base commit and set up the same agent and model. Pause Turbo there before moving.

1. In Direct Chat, open **Chat options → Move chat to Mac** and pick the other Mac.
2. Review the project, agent, base commit and changed files. Let a running reply finish, clear queued messages and close the chat terminal first.
3. Choose **Move and continue**. The first passkey confirmation saves the transfer and makes the original chat read-only. The second authorizes the receiving Mac to start work using its own account and spending limits.

The phone carries the transfer over each Mac’s paired connection. The receiving Mac creates an isolated copy and restores the conversation text, local commits, staged edits, unstaged edits and new non-ignored files. It starts a fresh agent session with recent conversation context. Its normal permission and spending checks apply. Neither Mac’s main checkout changes. Approval grants, provider sessions, tool logs, ignored files and per-turn rewind snapshots stay behind.

If interrupted after the first confirmation, tap **Retry move**. If the sheet closed, return to the original chat and use **Chat options → Retry move** with the same pairing. Keep the original until the new chat opens. A retry looks up the existing transfer before starting work. A failed agent launch may need a new message on the receiving Mac.

Both transfer paths accept up to 32 linear commits and a packet up to 2 MiB before compression and 220,000 characters after compression and encoding. It refuses unsupported content such as binary changes, symlinks, submodules, protected files, attachments, local workflow commands and detected secrets. Review private project content before moving it.

### Copy a Lead draft

In Lead, tap the conversation title and choose **Continue on another Mac**. On Mac, choose **Copy to Lead draft** in the workspace menu. Review the excerpt and choose **Open draft**. Only the displayed text carries over. Edit it and tap **Send** when ready. This also works as a text-only fallback for older Direct Chat hosts.

## Widgets, the Live Activity, Siri and Control Center

These show what the app last saw and open the app. None of them approves, sends or changes anything, and none of
them connects to your Mac on its own: they read a small summary the app keeps on the iPhone, and a tap lands in the
app (behind its unlock when *Unlock approvals when I open Toolroll* is on).

- **Widgets.** Home Screen (small, medium, large) and Lock Screen (circle, rectangle, inline): how many things need
  you, what's running, and the last result. Tap a row to open that task.
- **Live Activity.** While work runs or something needs you, the Lock Screen and the Dynamic Island show the counts
  and the next task. It updates while the app is open and says "Open to refresh" once it's 15 minutes old. Turn it off
  in Settings → Widgets and Live Activity.
- **Siri and Shortcuts.** "What needs me in Toolroll?", "What's running in Toolroll?", "Ask the lead in Toolroll"
  (your words go into the Lead tab as a draft; nothing is sent until you tap Send; with several Macs paired, the app
  asks which Mac's conversation it's for, the one on screen listed first), and Open task / Open Toolroll.
  Answers are as of the app's last update and say how old they are.
- **Control Center.** "Open Needs you" opens the app on what needs you. Add it from Control Center's edit mode, or as a
  Lock Screen button.

**Show task titles** (Settings → Widgets and Live Activity) is off by default, so anyone holding your iPhone sees
counts only, and your Mac's name shows as "Your Mac" ("2 Macs" with two; their counts add up, and a tap opens the
task on its own Mac). Turned on, titles, project names and the Mac's name appear on
these surfaces (hidden on the Lock Screen while the iPhone is locked, and Siri says counts only until you unlock);
anything that looks like a password or key is hidden whole, the same rule your Mac uses for messages. Removing the
phone clears all of it; if the iPhone can't update or remove that copy, widgets and Siri show nothing and Settings
says so.

There's no "Lock approvals" control: leaving the app already locks this iPhone's approvals on your Mac.

## Getting the app

**The iPhone app isn't on the App Store yet.** Until it is, you build it from this repository and install it on your
own iPhone with Xcode.

You need:

- a Mac with Xcode 16 or later (the app is Swift 6);
- an iPhone on iOS 17 or later, and its USB cable (or the same Wi-Fi, once the phone is paired with Xcode);
- an Apple Account signed in to Xcode (Xcode → Settings → Accounts). A free account works. Apps signed with a free
  account stop opening after 7 days; build and run again to renew. A paid Apple Developer account lasts a year.

Steps:

1. Open `ios/ToolrollCompanion.xcodeproj` in Xcode.
2. Select the **ToolrollCompanion** target, open **Signing & Capabilities**, and choose your own **Team**.
3. Change the **Bundle Identifier** to one of your own, for example `com.example.toolroll`. The checked-in identifier
   belongs to the project's own team, so Xcode can't sign it for you. Do the same for the **ToolrollWidgets** target
   (it must start with the app's, for example `com.example.toolroll.widgets`), and set the project's
   `TOOLROLL_APP_GROUP` build setting to a group of your own, for example `group.com.example.toolroll`.
4. If Xcode says your account can't use a capability listed there, remove that capability. The app doesn't need any
   capability beyond signing; without App Groups the widgets and Siri answers just stay empty.
5. Connect your iPhone and pick it as the run destination. The first time, turn on Developer Mode on the iPhone
   (Settings → Privacy & Security → Developer Mode) and restart it when asked.
6. Press Run. If the iPhone says the developer isn't trusted, open Settings → General → VPN & Device Management, tap
   your Apple Account and choose Trust.

## Pairing

1. On your Mac, open Toolroll → **Settings → Phone**. An instance operator turns on phone access there (with their
   Toolroll password). Pairing needs a Toolroll password: an account without one is asked to set one first.
2. Choose **Pair an iPhone** and enter your password. The page shows a QR code that works once, for 5 minutes.
3. In the app, tap **Pair with your Mac** and scan the code. Give the phone a name you'll recognise.
4. The Mac's page switches by itself to a short code. Check that the iPhone shows exactly the same code, then click
   **Codes match — pair** on the Mac. If the codes differ, click Cancel: someone else scanned your QR code.
5. The page says "Finishing on the iPhone…" and then that your iPhone is paired.

Settings → Phone lists your phones with when each was paired and last connected. You can rename a phone there, and
**Remove** takes effect at once. Changing your password signs your phones out; pair them again. A Mac holds at most 32
phones.

## How the phone reaches your Mac

The phone always tries the direct way first.

**Directly, with no relay.** Toolroll listens for phones on port 4199 (or the next free port up to 4209; set
`TOOLROLL_PHONE_PORT` to choose another). A phone on the same Wi-Fi connects straight to the Mac's local address. With
[Tailscale](https://tailscale.com/download) on both the Mac and the iPhone, the phone connects directly from anywhere
through the Mac's Tailscale address. Settings → Phone shows each address, labelled Wi-Fi / Ethernet or Tailscale.

For the direct way to work:

- **Allow incoming connections.** If macOS asks whether Toolroll may accept incoming connections, click Allow. If you
  clicked Don't Allow, change it in System Settings → Network → Firewall → Options.
- **Allow Local Network on the iPhone.** The app asks the first time it looks for your Mac. If you declined, turn it on
  in Settings → Privacy & Security → Local Network → Toolroll.
- **Keep the Mac awake and Toolroll running.** Phones can't reach a Mac that's asleep. On a Mac that stays plugged in,
  turn on "Prevent automatic sleeping when the display is off" (System Settings → Energy, or Battery → Options on a
  laptop).

**From anywhere, through a relay (optional).** When you turn on phone access, you can also let the phone connect
through a relay when it isn't near the Mac. The default relay is `relay.toolroll.dev`, run by Toolroll. Everything
between the phone and the Mac is end-to-end encrypted (Noise, with keys that never leave the two devices). The relay
sees when your phone and Mac connect, from which addresses, and how much they send, never what they send. It can't
read your work or act for you. You can turn this off at any time in Settings → Phone. Start Toolroll with
`TOOLROLL_RELAY_URL=off` to remove the option entirely.

## Running your own relay

You can point Toolroll at a relay you run yourself by starting it with `TOOLROLL_RELAY_URL=wss://relay.example.com`.
The relay contract is in [`relay/PROTOCOL.md`](../relay/PROTOCOL.md). Two implementations live in this repository:

- `relay/reference/` — a small Node server with a Dockerfile, for any host that can run a container behind TLS;
- `relay/cloudflare/` — a Cloudflare Worker with Durable Objects.

A relay is a public endpoint, and its usage is billed to whoever runs it. If you deploy the Cloudflare relay, set a
usage alert on your Cloudflare account (Notifications → Billing / Usage-based billing) so an unexpected surge of
requests reaches you as an email before it reaches your bill.

## When it doesn't connect

| What you see | What to check |
| --- | --- |
| "Can't reach your Mac" | The Mac is awake, Toolroll is running, and phone access is on in Settings → Phone. On the same Wi-Fi, check the macOS firewall prompt and Local Network on the iPhone. |
| Settings → Phone says phones can't connect directly | Another app is using the phone port. Quit it, or start Toolroll with `TOOLROLL_PHONE_PORT` set to a free port. Connecting from anywhere still works if it's on. |
| "Another Toolroll with this workspace's keys is connected to the relay" | Two copies of the same workspace (for example a restored backup) are running with the relay on. Stop one, or turn off connecting from anywhere on one of them. |
| The app says your Mac removed this iPhone | The phone was removed in Settings → Phone, or your password changed. Pair it again. |
| "Toolroll on your Mac was reset or restored" | The workspace was restored or set up again. Pair the phone again. |
