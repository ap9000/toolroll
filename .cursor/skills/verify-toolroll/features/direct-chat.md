# Direct Chat

A person talks straight to one coding agent (here the scripted Claude) in a chat with its own working copy, and can review changes, rewind files, fork, and ship.

## Sub-features
- New chat composer on `/direct-chats`.
- A turn with the agent's steps, reply (heading, table, code block).
- Per-turn actions: Rewind files, Fork (Rewind chat and Rewind both appear on earlier turns once there are two or more turns).
- Chat / Terminal tabs, Changes count, Ship.

## How to get to it (user POV)
Open **Chat**, start a Direct Chat with an agent, type a message and send it.

## Driving it with Playwright
`drive --feature direct-chat` opens `/direct-chats`, waits for `#dc-new-prompt`, fills "Audit the discount math", submits `[data-direct-chat-new-composer]`, waits for the URL `/direct-chats/<32 hex>` and for the first `[data-turn]` to show the "Discount check" heading, then screenshots.

## Gotchas
- The send button stays disabled until an agent is ready; the drive waits for it to become enabled.
- The reply comes from the scripted stand-in, so it is the same every run; say it is synthetic when sharing screenshots.
- On phone the code block's Copy button sits over the first code line; check it when reviewing code blocks.
