# Automatic approvals

Open a project, then **Operating mode**. An instance operator can sign an expiring project policy once (1–7 days) and revoke it in one click. The policy belongs to its signer: other accounts and machine submissions cannot use that person's filing authority.

For a trusted workflow with instructions supplied upfront, choose:

1. **My filings → approve the moment I file them**.
2. **Planner approval → auto-approve plans that preserve my filed contract**.
3. **Reviews → agent-review every finished build**. Both new presets enable reviews; existing signatures retain their original choices.
4. Optionally enable drafted repairs, with a cap of 1–3 attempts. Automatic merging is a separate selection and also requires an existing merge-capable publication grant.

Use Standard to keep safe unattended permissions. Hands-off additionally defaults new filings to full agent permissions. The confirmation screen shows the resolved authority before the password signs it. The signature is bound to that repository as well as the terms; changing the open project invalidates the form.

When filing **Plan task**, supply the goal, acceptance criteria, and paths in **Edit details**. Those fields become the pre-authorized contract. The planner may design the implementation without asking for another scope approval if it reproduces those fields, exclusions, risk, quality, budget, permissions, and agent route exactly. A title-only request still needs approval of the contract the planner invents.

Automatic planner approval is new, explicitly opt-in, and never inherited by existing modes or tasks. Signing a mode does not automatically approve the backlog. New signed-in console filings use the policy; a credentialed `task plan` request or scope filing on an already requested plan can also authorize its current contract. The general proposal/intake door remains unapproved. Templates that are intentionally filed by the signed-in operator follow the same filing policy; mate, scout, coordinator, and revision proposals do not inherit planner authority.

The task page shows when unchanged-plan approval is enabled. The action ledger records both the pre-authorization and the final approval or need for a person. The scope retains the operator and mode digest as its approval basis.

## Touchpoints

| Touchpoint | Automatic behavior |
| --- | --- |
| Signer's complete scope filing | Existing filing policy, now also connected to the main task form |
| Planner's unchanged contract | New explicit option; verified source, plan artifact, and execution terms required |
| Scope amendment or unanswered agent question | Pauses for the operator |
| Build evidence and quality checks | Existing validation remains required |
| Agent review | Runs automatically when enabled; review comments requiring a revision keep their existing human action |
| Drafted repair of named unmet criteria | Optional existing bounded repair policy, at most 3 attempts; integrity and no-progress checks still stop it |
| Merge | Optional existing automatic merge policy, with a publication grant and green CI on the exact commit |
| A provider's plan running out | The attempt fails with its reason and waits; nothing switches to another agent or account |

Expiry, revocation, access changes, mode renewal, source drift, missing or tampered plan evidence, and stale worker leases cannot silently widen approval. The final plan, approval, and ledger event commit under the same fenced transaction. A failed transaction grants nothing. Already-running work retains the existing stop/recovery behavior.

CLI example, using the existing credential prompt:

```sh
toolroll mode set --repo /path/to/project --name standard --auto-approve true --plan-auto --days 1 --as owner
toolroll task plan task-id --as owner
```

Schema v55 adds the pending plan-authorization record. Migration preserves existing mode bytes and project grants; older binaries must not open the upgraded database. This source change does not enable a policy or migrate the running desktop installation automatically.

## Turbo mode for Claude Direct Chats

Open **Settings → Project → Turbo mode** and choose **Approve routine steps automatically**. Turbo is off by default. Turn it on for the next message. If you turn it off during a Turbo chat, Claude asks before each remaining step and returns to its usual permissions with the next message. An approver signs in through the console and confirms with their Toolroll credential to turn it on, turn it off or add a scope. Removing a scope takes one click.

All four scopes start selected. Choose which steps Claude can take on its own.

- **Read files** covers reads and searches inside the chat’s copy. A content search asks if it could reveal a secret file or Toolroll can’t finish checking the folder.
- **Edit files** covers creating and editing ordinary files there. Copying or moving a file asks if the destination already exists.
- **Run tests and builds** covers recognized check commands. Turbo checks for a local executable before approving a supported `npx` command. Tests and builds run the project’s own code, which can use your home folder and the internet. On Mac and Linux, Toolroll closes its own data and a few other places to it: see [What an agent can reach](guide/security.md#what-an-agent-can-reach). On Windows it closes nothing. Review the project before enabling this scope.
- **Local git** covers status, diff, log, show, listing and creating local branches, adding files and committing with a message. Adding a folder or everything at once asks if it could include a secret file.

Deletion and destructive Git operations, network requests, installs, project tools, shipping or publishing, secrets, paths outside the copy, Git or agent settings, and steps Toolroll cannot verify ask first. Allowing a step allows that step once and nothing else. The copy normally has no Git remote. Use **Ship** to send work out.

An approver can pause or resume in chat, and resume in project settings. Scope changes and pauses apply at the next step, including during a reply. While paused, Claude can still manage its task list, plan, look up available tools and manage its own background commands. Subagents follow the same checks as the main chat. The signed-in chat owner must be a project approver to choose **Allow once** or **Don't allow**. On a paired phone, unlock approvals with your passkey to allow a step or resume. You can deny or pause while locked. If the full input cannot be shown safely, only denial is available. Changed input is refused. Requests expire after four hours and close when the turn stops.

Open **Activity** for all steps. The count shows automatic approvals up to **1,000+**. Toolroll keeps steps for 90 days and records settings changes and human decisions in the action ledger. Claude’s interactive terminal asks in the terminal and keeps its decisions separate. Codex, OpenRouter, Pi, Gemini and ACP chats run outside Turbo mode.
