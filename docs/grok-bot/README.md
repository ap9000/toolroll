# Toolroll for Grok Bot

Control and inspect a local Toolroll installation from Grok Bot using the `toolroll` CLI on your computer.

Grok Bot templates do not include binaries, scripts, MCP servers, or credentials. You install `toolroll` on your computer, mint a scoped local credential with your Toolroll password, and load this template's instructions, skills, and routine into Grok Bot.

## What this bot can do

Every command runs under a dedicated, revocable principal: **`Grok Bot via <your-account>`**.

- **Read**: installation status, items waiting on you (with deep console links), morning brief, task lists, task details, compact task review briefs, roadmap schemas/boards/items, saved spend summaries, and read-only release status.
- **File**: queue new unapproved tasks (`task add`, quarantined so a person must approve before anything plans or builds) and add roadmap items to Inbox (`roadmap add`, stamped with agent provenance and subject to agent quotas).
- **Steer and send back**: add steering notes to existing tasks (`task steer`) and request same-task revisions (`task send-back`) with explicit feedback attributed to `Grok Bot via <your-account>`.

## What this bot can never do

Enforced server-side by Toolroll (not only by prompt instructions):

- Approve plans, scopes, tasks, or releases.
- Accept, complete, merge, or land task results.
- Close, send, or resend review findings.
- Start, prepare, carry, revoke, or approve releases.
- Change settings, models, operating modes, sandbox rules, network allowlists, or check commands.
- Start interactive terminals or agent threads.
- Spend money or trigger automatic planning, builds, retries, or chat turns.
- Read provider API keys, passwords, tokens, backups, or exports.

Approvals and acceptance are always performed by a person in Toolroll on Mac, web, or phone. When something needs a person's decision, the bot hands you the exact console URL.

## Setup

### 1. Install Toolroll on your computer

Install Toolroll 0.9.165 or newer and confirm `toolroll` is on your `PATH`:

```bash
toolroll --help
```

If you have not initialized Toolroll or set a password yet, start Toolroll and set a password first (`toolroll password set`).

### 2. Connect Grok Bot behind your password

Run:

```bash
toolroll grok connect
```

Toolroll verifies your password (the same proof ceremony as `toolroll lead token`) and mints a scoped, revocable credential for `Grok Bot via <your-account>`.

- The credential is written atomically to `<toolroll-state-dir>/.toolroll-secrets/grok-token` with file mode `0600`.
- The secret is **never** printed to stdout, stderr, or JSON.
- The `toolroll` CLI reads it automatically whenever `--as grok` or `TOOLROLL_AS=grok` is set.

Verify the connection:

```bash
toolroll grok status --as grok --json
```

### 3. Add the bot template in Grok Bot

Create a Grok Bot using the files in this folder and grant it local CLI access on your computer:

- **Instructions**: [`instructions.md`](./instructions.md)
- **Skills**:
  - `/needs` — [`skills/needs.md`](./skills/needs.md)
  - `/status` — [`skills/status.md`](./skills/status.md)
  - `/task` — [`skills/task.md`](./skills/task.md)
  - `/file` — [`skills/file.md`](./skills/file.md)
  - `/release` — [`skills/release.md`](./skills/release.md)
- **Routines**:
  - Morning brief — [`routines/morning.md`](./routines/morning.md)

### 4. Disconnect or revoke access

Revocation takes effect immediately:

```bash
toolroll grok disconnect
```

Toolroll verifies your password, revokes every active Grok Bot credential for your account in the database, and removes the local credential file. Even if a copy of the credential file existed elsewhere, it stops working immediately.
