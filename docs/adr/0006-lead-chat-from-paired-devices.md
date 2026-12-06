# Lead Chat from Paired Devices

An approver can talk to their lead from the Toolroll iPhone app: read the central conversation or a task's own thread,
send a message, and watch the reply being written. The phone is another way into the same conversation the console
shows, not a second chat system: the same threads, the same personal queue, the same projected replies and cards.

A message from a paired iPhone is **the lead's own work, never a person's act**. It cannot approve, accept, land, ship,
resume or confirm anything. Those acts stay on the passkey verbs of [ADR 0005](0005-passkey-phone-approvals.md) and on
the Mac.

## Decision

1. **Approvers only.** `chat.read`, `chat.send` and `chat.watch.subscribe` (`src/companion/daemon.ts`,
   `PAIRED_DEVICE_CHAT_ROUTES`) answer only when the console wires chat handlers (`src/companion/chat.ts`). They answer
   only to a device that still stands, for an account that is an approver over the projects the console admits for it.
   A viewer gets `not_approver` and the app shows "The lead talks with approvers. Ask an approver to change your role."
   Nobody's conversation is readable without that standing. `device.hello` lists `features: ["chat.v1"]`, and the
   protocol stays at version 1.
2. **Threads are the console's own.** The phone names either the central conversation or a task. A task resolves to its
   family and is checked visible to the account. The thread key is the family's root (`task-views.ts` `taskChatFocus`,
   `lead-doors.ts` `recordInTaskChat`). A read never opens a thread or starts a session; the first send does, through
   `resolveChannelLead(…, scope)`, under the same membership terms a paired chat app uses. Direct-API chat stays on the
   Mac.
3. **Every send waits in the person's queue** (`PersonalQueue.queueFromPhone`). The queue runtime runs it under
   `withActor({ account, lead: true })`, so every model step and every tool runs as the lead (`scope.ts`
   `machineActing`), and the approval doors refuse it. It gets no workbench look, no instant actions and no Direct Chat
   hooks. The queue's caps (10 messages, 20,000 characters) are the person's, shared with console sends.
4. **Durable provenance, re-proved at every step (schema v189).** The message, its `lead_queue` row with
   `origin = 'phone'`, its `companion_chat_origin` row and a ledger line ("phone chat message", never the words) are
   written in one transaction. The origin row records the device, account, credential generation, workspace, recovery
   generation, idempotency key, request hash, session and thread. Before admission, before every model dispatch, after
   every wait and before every tool, the queue checks `phoneOriginStands`: the device is paired, activated and not
   retired, under the same account and generation, in the same workspace and recovery generation. A phone row with no
   origin row fails closed and is never run as console work.
   - Removing the device (`revokeDevice`, Settings → Phone with the service off) cancels its waiting messages and fails
     its running turn now. Every queue pass also ends phone work whose origin no longer stands, which covers password
     changes, access changes and swept tombstones.
   - A restore ends phone work before it wipes the origins (`restore-retirement.ts` step 9a). Its postcondition checks
     that no phone row is waiting or running.
5. **The receipt is the origin row (F5).** `chat.send` does not use `device_idempotency`, which expires after 24 hours.
   A replay with the same device, key and canonical request hash (thread kind, family root, words, attachments and
   context) returns the original message for as long as the row lives, even after the session has changed. The same key
   with a different hash is `idempotency_key_conflict`. The phone retries an ambiguous send with the same key for at
   most 24 hours. A new key only ever comes from a new tap.
6. **Fixed validation order (F6).** The checks run in this order:
   1. parameters;
   2. the text is 1 to 2,000 characters after trimming, and `scanForSecrets` finds nothing;
   3. who is asking and which thread (no side effects);
   4. the receipt;
   5. the limits on new sends: per iPhone 6 a minute and 60 an hour, per account 10 a minute and 120 an hour, each its
      own token bucket;
   6. the conversation (this may start a session);
   7. the queue transaction.

   No refusal writes a row or starts a session.
7. **Bounded by bytes, whole (F7).** Every watch record is capped field by field and collection by collection: at most
   8 steps of 12 tools, labels of 120 characters, a 40,000-character text cut further until the record fits. The whole
   record, the RPC envelope included, is ≤ 56,000 bytes, under the 60,000-byte frame. A record that still can't fit is
   sent as `{k:"changed"}`. `chat.read` drops whole oldest messages (setting `earlier`) until the response, envelope
   included, is ≤ 512 KiB. A single message still too big has its text cut and its cards emptied and marked cut. A cut
   card offers only "Open on your Mac", so terms are never shown in part beside an action. The chat watch goes through
   the same watch promotion as the run watch and `workspace.events` (four at once, see below).
8. **Cards are read-only in Slice 1.** They show their terms, with "Open task" and "Open on your Mac". The door rules
   for a later phone confirmation already apply (`lead-doors.ts`):
   - the person inference never counts a phone (`doorPerson`);
   - `phoneConfirmable` is a positive allowlist (never resume, unhold, scope, agents or approvals);
   - a phone call carrying `person`, `typedStart`, or `confirm` (except on a reversible answer) is refused;
   - `executeSharedAction` refuses approvals, challenge acts (`result_accept`), credential acts and anything needing
     review from a phone.

   Slice 3 turns them on (item 11).
9. **Drafts need a tap.** Offline, the app keeps what was typed as a draft and never sends it without the person
   tapping Send (threat model invariant 8, unchanged).
10. **Attachments both ways (Slice 2, schema v191).** `device.hello` adds `chat.attach.v1` when this Mac keeps
    attachments (a file database).
    - *Upload first, send second.* The phone uploads each file with `chat.upload.begin|part|finish`
      (`src/companion/attachments.ts`): resumable and idempotent per device and key, quotas reserved at begin against
      the declared size, each part appended and fsynced only at the committed offset. Finish hashes the file, sniffs its
      type and checks it: photos (JPEG, PNG; ≤ 4 MiB, ≤ 8,192 px a side) must carry no Exif, XMP, IPTC, comments or
      PNG text chunks anywhere in the file — every scan is walked to the end of the image, and nothing may follow it
      (the phone re-encodes and strips them; the Mac refuses any that remain); text, Markdown, JSON and logs (≤ 1 MiB)
      must be UTF-8 with no NUL and no secret; PDFs (≤ 10 MiB) must not be encrypted, every non-image stream must decode
      within the limits through filters the Mac reads (Flate, ASCIIHex, ASCII85; names read with their #xx escapes; an
      indirect /Filter only when it points at plain names; anything else, a predictor on a text stream, or a stream past
      the limit, refuses the file), text is read with the font it is drawn in — only through that font's own ToUnicode
      map, every code mapped, CID fonts with a map — and the decoded text (literal and hex strings, UTF-16, pieces joined
      across kerning and ligature spans) must hold no secret. That scan is a safeguard,
      not a proof: it can't read text drawn as pixels. A refused file is deleted with its upload.
    - *Then the send names them.* `chat.send` takes `attachments: [id…]`. The request hash includes the ids in order, so
      the receipt is looked up **before** their readiness: a replay after the first send consumed them is still the same
      message. A new send's attachments must be this device's own, finished and unsent (`ready`, under 24 hours), at
      most 4 photos and 3 files, and a PDF's pages (rendered on the phone, `kind = 'page'`, bound to the PDF by its
      hash) only beside that PDF. They become the message's in the queue transaction; a race for one loses the whole send.
      Words are optional beside an attachment.
    - *Into the turn.* The queue runtime gives the turn its images (photos, then PDF pages, at most 4) and puts its
      files' contents in DATA, redacted with the lead's view (paths, project names, digests, people) and framed as
      untrusted file contents (each text file's and PDF's decoded text, the first 32 KB; for a PDF, how many pages are
      shown and that they are an unverified preview rendered on the iPhone), never in the operator's words. The lead
      reads on with `get_attachment {file, offset}` (a deferred read tool): only a file attached to a message in the
      turn's own thread, by its handle `<message>.<n>`, in pieces under the tool result cap, redacted like every tool
      result. Later turns
      see only counts in the operator's words (`[attached: 2 images, 1 file]`): a filename is text anyone can shape,
      so names and contents reach the lead only inside the DATA framing. A console message that had to wait in the queue now keeps its images the same
      way (`origin = 'console'`): the queue used to drop them.
    - *Reading back.* `chat.read` lists each message's attachments and the lead's result images. `chat.attachment.read`
      returns one in pieces only through its row: this account's, attached in a live thread it may see now, or this very
      device's unsent upload. Result images are re-verified from their saved record on every read.
    - *Storage and retention.* Bytes live at `<dataDir>/chat-attachments/blobs/<aa>/<sha256>` (0600 files, 0700
      folders, no links followed, hashed before use). Unsent uploads go after 24 hours or when their device stops
      standing; a message that never ran keeps no attachments; attached ones go 30 days after their thread closed.
      Retired rows are a durable deletion queue and count against the quotas until their bytes are freed (a row goes only
      once its file is deleted or already gone; any other failure keeps it for the next pass, and is logged); files no row
      names are found by a walk that carries on where the last one stopped. A console message's queued images count
      against the account's space too. A restore retires every unsent attachment and wipes the uploads (ADR 0001).

11. **Live cards (Slice 3; schemas v192 and v193).** `chat.read` marks each pending card with what it does on the phone,
    derived on the Mac from the saved card, never from what the phone sends:
    - *Tap cards* (`canConfirm`, the positive allowlist): `chat.card.confirm {card, idempotencyKey}` runs the shared door
      with `via: "phone"`, the device and full authority. The door re-proves the live paired iPhone of the confirming
      account on every install, before the CAS and in every executor (`soloChatSeatRefusal`, phone branch). A solo
      install also needs the one active person. Stop and decision records name `'phone'` (v192). Pause and Resume
      requests also name it (v193). Steering is allowlisted by mode. A steer Resume also needs this phone's approvals
      unlocked (`unlock: true` on the read; `passkey_step_up_required` otherwise). A Stop card asks before it is sent.
    - *Approval cards* (`act`: a plan approval, a result acceptance, or a resume in either shape) are never confirmed by a
      tap. The phone asks the Mac for exactly the card's terms (`approval.challenge`). It refuses before showing
      anything when the binding differs from the card, then shows the Mac's wording and bound facts beside the lead's
      card. It confirms through the passkey verb (`task.approve`, `task.accept`, or `task.resume`, a Gate 2 verb bound to
      the task, the stopped attempt and the stop as it stands). `chat.card.confirm` then only settles a card whose proof
      exists for exactly that binding (`provedCardOf`). It never settles a card for a similar task, an older proof or
      another digest.
    - Everything else offers "Open task" or "Open on your Mac". A card cut short never acts.
    - Each confirm and dismiss claims its receipt, acts and settles its answer in one transaction, durable and capped
      per phone. Both are rate-limited.

    Work routes from the phone (Wave 2): an unhold needs the exact hold id. An irreversible answer needs this phone's
    approvals unlocked, re-proved in the write (`confirm: true` alone is refused). A retry needs the build and plan
    digest it was pressed on, and never renews a fast start's window.

## Live updates on the phone: `workspace.events`

The phone hears the same room stream as the console's pages (`GET /live`, `src/server/live.ts`) instead of polling.

- **Method.** `workspace.events` with `{ rooms: [...] }`: 1 to 6 different names from `workspace`, `summary`,
  `task:<id>`, `agent:<run>`, `chat` and `chat?task=<id>`. It is a watch (CHUNK records, END, CANCEL stops watching
  only). Listed in `device.hello` as `workspace.events.v1`; a phone that doesn't see it keeps polling.
- **Admission.** `deviceStream` in `src/server/live.ts` joins the very room sets `GET /live` serves, with the same
  checks a page's rooms get, proved by the device's standing (`stands`) and the account's project access instead of a
  session or token. A task, run or task conversation the account can't have (deleted, or not its to see) doesn't
  refuse the rest: the stream opens with the rooms that pass and sends `gone` for that one, as a room that stops
  passing later does. It is `not_found` only when no room passes. Rooms the phone has no screen for (flows, team,
  direct chat, the Live grid), repeats and more than four `agent:` rooms are `invalid_params`. The `chat` rooms are approvers' only and change when the
  chat watch would say `changed` (their fingerprint is the thread's).
- **Records carry no content.** `{k:"change",room}`, `{k:"gone",room}`, `{k:"reload"}` and `{k:"tick"}` (after each
  15 s keep-alive, every room proved first). The phone re-reads only what a record names, under its own checks. Every
  room is re-proved on every signal; a phone that no longer passes hears `gone` for each room and the watch ends.
- **Four watches.** `MAX_CONCURRENT_WATCH_STREAMS` is 4 (`src/companion/framing.ts`), and `run.watch.subscribe` takes
  `file: "all"` (with `cursor` and `subCursor`) to carry the main log and the helpers' on one watch, each record naming
  its `file`. A build, the lead conversation and `workspace.events` fit together. `device.hello` lists `watches.v2`; a
  phone that doesn't see it keeps two watches.
- **Run rooms hear the log.** A run's log is a file the worker appends to, not a database write, so an `agent:<run>`
  room's fingerprint is the run's row plus a digest of its main and helper logs' identity and size (read through the
  checked opener, `fileMark`). While someone watches it the room looks every second, so a log that grows reaches
  every surface within 2 s with no client poll; a room nobody watches looks at nothing. The phone joins the rooms of
  its newest four running runs (Running) after the workspace and the task on screen, and reopens the stream only when
  that set changes; a run's `change` re-reads the fleet, not the Work lists. A room it hears `gone` for is left out
  when it reopens, and a Mac that refuses the whole set as `not_found` (an older one) is asked for only the workspace
  and chat.
- **Polling.** The phone polls slowly (60 s) only while the stream is down, and reconnects when no `tick` arrives for
  45 s. The chat watch re-reads on the bus and on a reply starting, with a 15 s safety net. A run watch (the open log
  itself) still re-reads every 2 s.
- **The Mac app and the terminal workbench** already stream `GET /live` (`ToolrollClient.streamLive`,
  `toolroll-api` `Client::live`). Both send `x-toolroll-live: 1`, so they hear `hello` and a `tick` every 15 s. They re-read
  only the room that changed: on the Mac, a workspace change re-reads the work lists, not everything. Timed reads that
  the rooms cover run only while the stream is down: the Mac's lead-busy and agent-request reads (every 10 s), and the
  terminal's transcript, watched panels and Live Fleet reads. The Mac reopens a stream that is silent for 45 s. One
  `GET /live` stream takes up to four `agent:` rooms, so the terminal keeps every pinned panel's run room: its rooms
  are each asked for once and ranked (the Live Fleet overview while open, the selected run, pinned runs, the
  conversation, then steps), cut to six. A run's `change` reads only that run's transcript and panels.

## Considered Options

- **Run phone messages straight away when the lead is free, as the console does.** The console's direct turn carries
  the browser's local look and instant actions. A separate phone path would have to strip each of them and keep
  stripping new ones as they're added. Always queueing gives one road with one set of rules, at the cost of one queue
  pass of latency.
- **Use `device_idempotency` for sends.** Its 24-hour, 1,000-row horizon is right for passkey verbs. A chat receipt must
  outlive a session rotation and an expiry, or a late retry becomes a second message.
- **Let viewers read the central conversation.** `/engine/chat` gives non-approvers nothing today. Changing that is a
  product decision, not phone parity.

## Consequences

- A lost or handed-over unlocked phone can add messages to its person's queue until it is removed. It cannot act: every
  card waits for the Mac, and the lead's turn runs as the lead.
- Removing a phone, changing a password or restoring a backup ends its waiting and running messages before their next
  step.
- Slice 2 (attachments, §10) is built on these rules; Slice 3 (cards) will be. Slice 3 needs a migration that lets the stop and
  decision records name the phone, the paired-device seat check for solo installs (in the shared door and in
  `applyChatTaskAction`), and typed card bindings for any passkey-backed card.
