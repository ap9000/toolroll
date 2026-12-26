# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Toolroll is for someone running coding agents on their own computer, alone or
with a small team. They may be asleep when a build finishes. They might have a
minute to answer a question on a phone, then inspect the diff at a desk.
Someone installing the open-source project for the first time should be able
to do both without knowing how Toolroll works.

## Product Purpose

Give the lead an outcome. Agree on what the crew may do. Come back to a
decision or a result you can inspect. Success means minutes of supervision
and no need to watch a transcript.

## Product Principles

1. **Ask only when someone can help.** Let the worker watch the queue and
   checks without spending model tokens on idle polling. Park a blocked task
   with a concrete question and keep other eligible work moving.
2. **Keep one history.** Home, Chat, the terminal, the apps and connected
   messengers use the same saved tasks, results, permissions and approvals.
   A teammate joining a thread should see the decision that was made.
3. **Show what happened.** Name the actual model, measured spend and check
   outcome. Say what is missing, failed, unmeasured or deferred to release.
4. **Make every decision work on a phone.** Keep the consequences as clear
   as at a desk. Leave the files and full history within reach.
5. **Make the next action obvious.** A newcomer should know what needs
   attention and what to do without reading a paragraph.

## Operating Context

- Start in Home or Chat. Use project knowledge to plan. Track tasks in
  Home and manage models, permissions, channels and people in Settings.
  Approval covers the exact scope, model, permissions, checks and evidence.
  For eligible work, **Build** accepts the terms shown with the request.
  See [who can approve](SECURITY.md#who-can-approve).
- Inspect the saved result, changes, checks and any screenshots. **Ready**
  means there is work to inspect. **Complete** records acceptance. Neither
  changes a check. Show damaged or missing material as a limitation and name
  any unmet requirement separately. A missing attachment alone should
  never force a new build.
- Mark the result complete or send it back with specific feedback. Keep the
  [revision](REVISION_TERMS.md) tied to its source. A project can enable
  [automatic review](../src/build-review.ts) and bounded requests for changes.
  Automatic repair needs a signed mode and stays within its limit. A review
  cannot grant approval. [Deployment](SECURITY.md#release-and-deployment)
  has its own requirements.

## Positioning

One MIT-licensed installation keeps the shared history in a local database.
Build on the same actions across web, Mac, iPhone, terminal, CLI, Telegram,
Slack, Discord and Teams. Use the [Toolroll design language](DESIGN.md) for
interaction, language and accessibility.

## Capabilities and Constraints

Work, task pages and Chat use React. Render the workspace on the server and
attach interactions in the browser. Move other pages to React as they change.
Keep server forms for sign-in, password steps, one-time secrets and releases.
Keep navigation scripts off sensitive pages. Serve assets locally under a
strict content security policy with nonces. Keep runtime dependencies small
and explicit in [package.json](../package.json).

## Brand Commitments

Use **Toolroll**. Keep the pre-0.5.0 name Standing Orders only where needed
for compatibility, including existing configuration, environment variables
and the `standing-orders` command. Keep the terms *lead*, *crew*, *task*,
*scope*, *approval*, *result*, *revision*, *project knowledge* and *decisions*
stable.

## Evidence on Hand

Use [real screenshots](media/ui/) and observed work. Label examples and
synthetic journeys. Never invent customer logos, testimonials, benchmarks
or pricing.

## Accessibility & Inclusion

Apply the [polish bar](DESIGN.md#polish-bar) to every change and review.
