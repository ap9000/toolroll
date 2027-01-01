# Remembering work across Lead conversations

A person should be able to ask “What did we decide about payouts?” and open the exact decision, source and design it affected. A prototype that displays a fee is evidence of a design, never evidence of consent.

## First increment

Lead can look up a phrase in one project's Page titles, slugs and Markdown bodies with page_list. It can find a visible screen by ID, title or path with canvas_list_screens, then read published pins separately. Both use the existing authorized readers. Only visible text can qualify a result. Open the source before relying on a match. Obtain the editable digest from page_read or the pin version from canvas_read_pins. A truncated search cannot establish absence. This is literal lookup, without adding an index, automatic ingestion or new storage.

## Proposed durable model

| Record | Identity and lifecycle |
| --- | --- |
| Workspace | A stable ID and membership for a personal draft, room or project. A repository is optional. |
| Item | An opaque ID, workspace, kind, current revision and archive state. A Page, board, screen and pin each have independent identity. Names and paths may change. |
| Revision | Immutable item ID, revision ID, parent, digest, author, time and source reference. Store large assets once by digest within the access boundary. |
| Block | Stable ID within an item, ordered within a revision. Markdown, citations, media, charts, screen references and live task views share the same structure. |
| Relationship | Typed edge between items or blocks with the originating revision. Distinguish a live reference from a citation pinned to a revision. |
| Decision | Reference to a person’s recorded choice and its exact terms. Track supersession explicitly. Draft claims, pins and AI summaries cannot create a decision. |

Keep existing Git Pages and Canvas captures authoritative. Map existing items to stable IDs in trusted state. Never infer continuity from a reused path. A board stores placement and references so moving a card does not duplicate its content. Attaching a private draft to a project previews the audience and linked material before sharing. Preserve identity and history without exposing earlier private revisions.

## Retrieval and speed

Start with a bounded project lookup. Measure cold and warm latency, retained memory and response bytes before scaling. Extend the existing Library projections and library_search_fts in src/library/indexer.ts and src/library/search.ts. Index changed blocks by workspace, item, revision and parser version. Keep Lead’s tool permissions in addition to Library access checks. Retire deleted and superseded entries. Recheck current access and source revision before returning even a title, count or excerpt. Never expose hidden matches through ranking. On stale or incomplete results use the authorized source or report the gap.

Persist findings and citations after each completed research step. Resume from the last saved step after interruption. Check source freshness and unresolved questions before repeating a search. Keep rich content in the Page and send a short summary and open action in chat.

## Delivery and acceptance

1. Reopen a conversation and retrieve a relevant Page and published screen feedback. Edit a Page, verify the obsolete text disappears and reject a stale edit. Repeat with revoked access and an unrelated project.
2. Create a private research Page without a repository. Record unresolved fees, linked sources and alternatives. Interrupt and resume without duplicate work. Support revision history and section-level edits.
3. Render the same blocks in chat, Pages and Canvas. Adapt Cadence's Markdown, table and revision logic. Verify safe source links, accessible fallbacks and offline app isolation. Check desktop and phone with long, empty and failed content, keyboard navigation and feedback through revision.
4. Offer repository creation and connection through one exact approval showing account, owner, visibility, target folder and initialization. Recheck identity before execution. Resume a partial clone without recreating the remote. Keep build permissions separate.
5. Replay the athlete marketplace conversation. A fresh thread must recover the saved brief, evidence and outstanding decisions. Revising the booking screen should preserve its pins and link the result back to the same brief. Report actual search counts, time to first saved result and checks performed.
