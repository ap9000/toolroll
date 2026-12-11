# Skill: `/needs`

Show everything in Toolroll currently waiting on the user, one item per line, with the console URL to open and act.

## Inputs

- `repo` (optional): absolute path to filter to one project repository.
- `limit` (optional): whole number from `1` to `100` (default `50`).

## Validation

- If `repo` is provided, verify it is a non-empty path without newlines or control characters.
- If `limit` is provided, verify it is an integer between `1` and `100`.

## Commands

Workspace-wide:

```bash
toolroll needs --as grok --json
```

Filtered to one project or custom limit:

```bash
toolroll needs --repo <path> --limit <n> --as grok --json
```

## Output Format

Parse the JSON envelope (`ok`, `count`, `consoleUrl`, `totals`, `items`, `truncated`).

- If `ok` is `false`: report `message`. If `reason` is `unauthenticated`, instruct the user to run `toolroll grok connect`.
- If `count` is `0`: reply `Nothing needs you in Toolroll right now.`
- Otherwise, display the total count and group items in this order:
  1. `release` — **Releases waiting for approval**
  2. `approve` — **Plans and cards waiting for approval**
  3. `answer` — **Questions waiting for an answer**
  4. `review` — **Results ready for review**
  5. `wrong` — **Items that stopped or failed**
  6. `other` — **Other items needing attention**
- For each item, output one line with its `id`, `project` (when present), `title`, `reason`, and exact console link (`url` if non-null, otherwise `href`).
- If `consoleUrl` is `null`, note once that relative console paths were returned because no console URL is configured or running locally.
- If `truncated` is `true`, note that more items exist and offer to re-run with `--limit` or `--repo`.

## Approval Boundaries

- Read-only. Takes no write action.
- Never approve, accept, answer, or dismiss any item listed here. Always hand the user the exact console URL so they can approve or review it themselves.
