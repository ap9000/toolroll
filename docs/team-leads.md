# Leads and shared threads

A lead has a name, a set of projects and working instructions. Each thread has its own history and audience. Everyone signs in with their own account on the same Toolroll server.

## Start in the browser

1. Open **Agents → Leads** to create your first lead and choose its projects. For another lead, choose **New lead** above the thread, or **New Lead…** in the Lead conversation’s menu on iPhone and Mac.
2. Open **Chat → Shared threads**. If a thread is already open, expand **Threads** to start another. Choose a lead, enter a title and select the projects. Choose **Shared** to invite people or **Private** to keep the thread to yourself.
3. In a shared thread, open **Shared** to see who has access. Choose a person and their access level. Choose **Can view** for reading, **Can send** for posting messages or **Can manage** for managing membership as well. Review the lead’s projects before choosing **Add person**. The person also gains access to the lead for those projects. An operator manages accounts and project access in **People**.

Each person reviews the provider and spending limits before enabling chat. Joining a thread grants no spending allowance or approval authority. **Send** saves a message immediately. Everyone sees the author and whether the message is **Queued** or the lead is **Working**. You can edit or withdraw your queued messages. **Stop** affects the running turn.

Open a proposed action to review its terms and confirm it with your own authority. Tasks filed from a shared thread belong to its lead. Open the saved result, inspect its checks and mark it complete or request changes.

When automatic updates are enabled, the lead summarizes new results and decisions once for the thread. Each person keeps their own read position. Idle checks make no model calls. A failed response stays visible and delivery never reruns the task.

Open **Threads** to switch threads, start a new one or return to **Private chat**. If you manage the lead, you can also open **Lead settings** there. Joining or creating a shared thread never copies private history.

## Connect the CLI

Use `toolroll connect` to [save a server connection](team-server.md#7-engineers-connect) for remote commands and `toolroll health`. Toolroll 0.9.68 removed the central lead management commands, `toolroll conversation` and central `chat` and `brief`. With a saved profile, use `toolroll chat --local` or `toolroll brief --local` for this computer’s lead.

## Project memory

Every lead reads the project's memory — instructions, references, lessons and decisions — and records settled choices as decisions with their reason. See [Project memory](PROJECT_MEMORY.md).

## Slack, Discord and Teams

Pair your own account under **Settings**. In [Slack](slack.md) and [Discord](discord.md), `status`, `task <id>` and `help` answer from saved records. If you manage a shared thread, send `team` in a channel and then `team <number>` to link it. Confirm **Mark complete** with a second tap on the card. [Teams](teams.md) needs an internet-reachable messaging endpoint.

## Telegram on your phone

Open **Settings → Telegram**, enter your password there and send the one-time `/pair` code to the bot within 10 minutes. The bot uses your project access and spending consent. **Unpair my phone** ends only your pairing. The operator saves the bot token once in Settings or with `toolroll bridge telegram token`.

Send `/team` in your private chat to list your threads. Send `/team <number>` to post under your own name and receive replies. Use `/team off` to return to your private chat.

**Everyone in a linked group can read the lead’s replies.** Only link a group if everyone in it may see the thread. Add the bot to the group and have someone who manages the thread send `/team` there, then `/team <number>`. A group follows one thread at a time. Use `/team off` to disconnect it.

Each person must pair their account and enable chat in Toolroll before sending. The bot saves paired members’ messages under their own names. It ignores other members’ messages unless they try a command, in which case it explains how to pair.

A Ready result reaches your chat as a card with **Open result**. Ask the assistant to mark it complete and confirm the card. The phone asks once more before recording that you handled that exact result. Request changes the same way. The revision keeps the task's identity. Password approvals, cancelling and publishing still open the console.

## Boundaries of this release

Shared coordination uses existing task execution and approval controls. Direct native coding sessions remain private to the installation operator. Team membership does not make the host filesystem or native provider login shareable. External agent wake adapters and automatic cross-lead delegation are not enabled. The paused external Codex watcher stays paused.

A thread’s projects are fixed. Start another thread to change which projects it covers. You can still see and transfer tasks owned by a coordinator.

The queue admits up to four threads per runtime and two per lead. One thread has one writer. Human messages take priority over recent automatic summaries. Waiting summaries gain priority without interrupting active work. Budget exhaustion preserves queued messages. Changed provider terms need fresh consent. Unknown delivery blocks another writer until the recorded activity is inspected. A timeout never counts as permission to repeat work.

Shared updates consume existing assignment-status records with a durable cursor. Some older task producers still use bounded reconciliation, so this is delivery of recorded observations, not a guarantee that every intermediate task transition is captured. Browser streams carry cheap refresh hints.

See [the load measurements](team-leads-load.md) for the synthetic 10,000-task fixture and its network and browser limitations.
