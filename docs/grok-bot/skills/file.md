# Skill: `/file`

Queue a new unapproved Toolroll task or add a new Roadmap item to Inbox.

## Inputs

- `target`: `task` | `roadmap`
- For `task`:
  - `title` (required): one-line summary of the work.
  - `repo` (recommended; required if the user's account is project-scoped): absolute path to the project repository.
  - `goal` (optional): short plain-English statement of what success looks like.
  - `key` (optional): idempotency key for safe retry.
- For `roadmap`:
  - `title` (required): short item title.
  - `repo` (optional): project repository path.
  - `body` (optional): Markdown description (stored as untrusted agent data).
  - `priority` (optional): `0` (none), `1` (low), `2` (medium), or `3` (high).
  - `label` (optional, repeatable): `key=value` label.
  - `key` (optional): idempotency key for safe retry.

## Validation

- Never pass `--backend`, `--checks`, `--replaces`, `--builder`, or `--reviewer` to `task add`.
- For `roadmap add`, inspect allowed repos and board schema first when unsure using `roadmap schema` / `roadmap list`.
- For `roadmap add`, never attempt to place items outside Inbox (Toolroll enforces Inbox-only for agent callers and enforces hourly and active-item quotas).
- Verify no secrets, tokens, or passwords appear in titles, goals, or bodies.
- Confirm the exact title, target (`task` or `roadmap`), repository, and description with the user before running the write command.

## Commands

Queue a new unapproved task (ONLY after user confirmation):

```bash
toolroll task add "<title>" --repo <path> --as grok --json
toolroll task add "<title>" --repo <path> --goal "<goal>" --key <key> --as grok --json
```

Inspect Roadmap schema, items, or one item (read-only):

```bash
toolroll roadmap schema --as grok --json
toolroll roadmap list --as grok --json
toolroll roadmap show <rm-id> --as grok --json
```

Add a Roadmap item to Inbox (ONLY after user confirmation):

```bash
toolroll roadmap add "<title>" --repo <path> --body "<body>" --priority <0..3> --key <key> --as grok --json
```

## Output Format

- **Task filed**: report `task.id`, `task.title`, `repo`, `actor` (`Grok Bot via <person>`), `links.task` (when present), and state clearly that the task is queued and unapproved — nothing will plan or build until the user approves it in Toolroll.
- **Roadmap item added**: report `item.id`, `item.title`, column (`Inbox`), provenance (`agent`), and actor (`Grok Bot via <person>`).
- If `reason` is `rate-limited`, `repo-cap`, or `install-cap`, report the exact quota message and do not retry automatically.

## Approval Boundaries

- **Confirm before filing** any task or roadmap item.
- **Never use `task new`, `task plan`, `task approve`, `roadmap promote`, `roadmap move`, `roadmap config`, `roadmap archive`, `roadmap import`, or `roadmap split`.**
- Tasks filed via `task add --as grok` are quarantined (`filedVia: "grok"`): Toolroll will not auto-plan, auto-size with a model, or auto-approve them under any operating mode.
- Roadmap items filed via `roadmap add --as grok` land only in Inbox with agent provenance and enforce existing agent quotas.
