# Skill: `/status`

Show current Toolroll installation status, active and queued work, spend summary, and Grok Bot connection health.

## Inputs

- `month` (optional): `YYYY-MM` for the spend summary (defaults to the current month).
- `includeSpend` (optional boolean, default `true`): include saved monthly spend summary.

## Validation

- If `month` is provided, verify it matches `YYYY-MM`.
- Never pass `--live` to `toolroll spend`.

## Commands

Core status:

```bash
toolroll status --as grok --json
```

Saved spend summary (optional or current month):

```bash
toolroll spend --as grok --json
toolroll spend --month <YYYY-MM> --as grok --json
```

Grok Bot connection health (when verifying setup or troubleshooting):

```bash
toolroll grok status --as grok --json
```

## Output Format

Parse the JSON envelopes and summarize concisely with plain labels:

- **Summary counts**: `figures.waitingOnYou`, `figures.running`, `figures.queued`, `figures.done` (or `running.count`, `queued.count`, `waitingForReview.count`).
- **Running**: list active tasks from `running.tasks` (`task`, `phase`, `run`).
- **Waiting for review**: list `waitingForReview.results` (`task`, `run`, `check.status`).
- **Queued**: summarize `queued.reasons` if `queued.count > 0`.
- **Sign-in or integration issues**: list any `signIn` entries or `integrations.broken` entries if present.
- **Spend** (when read): show `month`, formatted spend from `totalMicrousd` (and `items` count, `unpriced` count, and any `budgets` near limit).
- If `waitingOnYou > 0`, suggest running `/needs` to get the direct console approval links.

## Approval Boundaries

- Read-only. Takes no write action.
- Never run `toolroll spend --live`, `toolroll up`, `toolroll stop`, `toolroll update`, or any command that changes settings or refreshes credentials.
- Never print or ask for credential file contents.
