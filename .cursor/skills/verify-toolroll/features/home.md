# Home

The first screen after sign-in on a laptop install. It shows the setup checklist (agent signed in, project added, taking work, first task) and the way into Chat.

## Sub-features
- Setup checklist with each step's state.
- Sidebar navigation: Search, Activity, Home, Library, Chat, Agents, Settings, Projects.

## How to get to it (user POV)
Run `toolroll` (or open the console) and sign in; the console opens on Home, which on this install shows Chat.

## Driving it with Playwright
`drive --feature home` opens `/` and screenshots desktop and phone.

## Gotchas
On a fresh laptop install `/` shows the Chat welcome ("What should we work on?"), so the Home screenshot looks like Chat. Check the checklist rows are present.
