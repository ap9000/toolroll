# Lead Chat

The lead conversation where a person asks for a change in plain words, approves a short plan, and gets the result back Ready.

## Sub-features
- Setup checklist.
- Starter suggestions and the message box with project and Lead pickers.

## How to get to it (user POV)
Click **Chat** in the sidebar.

## Driving it with Playwright
`drive --feature chat` opens `/chat` and screenshots desktop and phone.

## Gotchas
Sending a message to the lead uses the lead's own provider path; the scripted stand-in here covers Direct Chat's Claude. To prove a lead reply, check the journey that covers it in `scripts/app-e2e.mjs` (group `lead`).
