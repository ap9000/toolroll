# Routine: Morning Brief

Run a read-only daily summary of what finished, what failed, what needs the user's attention (with deep console links), and recent spend.

## Schedule

- Suggested cadence: once daily each morning (for example, 08:00 local time).
- Default lookback window: `24h` (or `12h` for an overnight-only check).

## Inputs

- `since` (optional, default `24h`): relative duration (`12h`, `24h`, `7d`) or ISO-8601 timestamp.
- `repo` (optional): absolute path to scope the brief to a single repository.

## Validation

- Verify `since` matches `<positive-integer><m|h|d|w>` or an ISO-8601 date/timestamp.
- Never run any write command during a routine.

## Commands

Primary morning brief:

```bash
toolroll brief --since 24h --as grok --json
```

Optional single-project brief:

```bash
toolroll brief --since 24h --repo <path> --as grok --json
```

Optional release check when a release is in progress:

```bash
toolroll release status --as grok --json
```

## Output Format

Read `since`, `until`, `finished`, `failed`, `needsYou`, `spend`, `incidents`, and `stranded` from the `brief` JSON envelope and present four plain sections:

1. **Needs you** (`needsYou.count`):
   - If `0`: `Nothing needs you right now.`
   - Otherwise, list items in priority order (`release`, `approve`, `answer`, `review`, `wrong`, `other`), one line per item with `id`, `project`, `title`, `reason`, and exact console link (`url` if present, otherwise `href`).
2. **Finished** (`finished.length`):
   - Count of completed builds since `since`, with one line per item (`taskId`, `project`, `title`, `branch` or `no changes`, and `url` / `href`).
3. **Failed or stopped** (`failed.length`, plus any `incidents` or `stranded` tasks):
   - Count of failed/cut-down builds since `since`, with `taskId`, `project`, `reason`, and `url` / `href`.
   - Mention open `incidents` and `stranded` tasks if non-empty.
4. **Spend** (`spend`):
   - Show `spend.totalUsd` (`spend.items` work items, `spend.unpriced` unpriced) over `since` to `until`, plus top projects from `spend.byProject` if non-empty.

If `ok` is `false` with `reason: "unauthenticated"`, report that Grok Bot is disconnected and the user can reconnect with `toolroll grok connect`.

## Approval Boundaries

- **Strictly read-only.** A scheduled routine must never file tasks, add roadmap items, steer tasks, send back results, approve plans, accept results, or start builds.
- Every action item in **Needs you** must end with the user's exact console link so the user approves or reviews it directly in Toolroll.
