# Toolroll design language

This is the design contract for Mac, iPhone, web and the Rust ratatui TUI. See [the gallery](/kits) for the shipping web components and [architecture](docs/architecture.md) for how Toolroll works. Existing screens adopt the contract as each feature changes. The mappings below describe the target.

## Principles

1. Use the platform’s navigation, type, controls, materials and accent. Keep the same task, thread, history, permissions and approvals wherever a person opens them.
2. Group by fill, spacing and weight. Reserve separators for rows in a group or table. Leave containers and controls without outlines. Always show keyboard focus.
3. Lead with the answer. Give the state, one sentence of outcome and one primary action. Fold supporting facts into the relevant detail.
4. Pair a status glyph with its word. Color adds meaning to the shape. A pill or dot alone cannot tell someone what happened.
5. Use the same nouns, verbs, shortcuts and glyph meanings across platforms. Keep terminal input intact.
6. Show the result of a change immediately. Reserve space for incoming data, ship no fonts and keep motion out of the critical path.
7. Say it once in plain English. Review both appearances and both narrow and wide screens.

## Information architecture

| Destination | Contents | Desktop route | Phone and terminal |
|---|---|---|---|
| Home | Needs you, Working, Done, then Roadmap and Archive | `/`, `/roadmap`, `/archive` | For you on iPhone and the default terminal list pane |
| Library | Pages, Decks, Canvases, Reports, References, Files. Filter by project, kind, author, state or update time. | `/library` | Searchable terminal list with Open in editor |
| Chat | Lead, team, direct and run threads | `/chat`, with `/term` for the terminal view | Lead and Threads on iPhone and the terminal thread pane |
| Agents | Fleet, flows, schedules and project model choices | `/agents`, `/agents/live`, `/flows` | Threads on iPhone and the terminal live fleet |
| Settings | General, Projects, Agents and models, Computers, Integrations, People, Approvals, Notifications, Appearance, About | Settings scene or `/settings/*` | Toolbar sheet and palette command |

**Projects filter Home, Library and Chat.** Put the filter in the desktop sidebar and the phone title menu. Manage projects from Settings or the command palette. Chat is the destination. A thread is one conversation. Chat and Terminal show the same thread and preserve its identity when switching views.

Mac and iPad use a split view. Desktop web follows the Mac. On narrow web, keep a stack for each of Home, Library, Chat and Agents, give Search a tab for the palette, and open Settings from the toolbar. In the TUI use a list, a thread and an optional inspector. Ink classic remains the screen-reader fallback.

### iPhone tabs

Use the system tab bar in this order — **For you**, **Lead**, **Threads**, **Roadmap**. For you keeps decisions first, the count of items needing attention, the task filters and Settings. Lead keeps its conversation and draft. Threads groups Direct Chats and agent tasks under **Waiting for you**, **Busy** and **Finished**.

A thread card is one button. The face, status in words and last signal stay together in all three places. Show a segmented bar only for reported steps. Keep untrusted tool details off the card. An answer is sent when the Mac accepts it, received when its turn reaches the agent and used when that turn finishes successfully.

Opening a thread moves the system selection to Threads. Back names the source tab and restores it, as does the edge swipe. Returning to Threads keeps the open thread. Select Threads again for the list. Cross-fade with Reduce Motion.

### Shared keyboard model — target, rebinds land with Home

| Meaning | Mac | Web | Rust TUI | iPhone |
|---|---|---|---|---|
| Command palette | ⌘K | ⌘K | Ctrl-K or `:` | Pull down to search |
| Activity | ⌘. | ⌘. | `.` | Live Activity or hold tab |
| New task or thread | ⌘N | ⌘N | `n` | Compose |
| Focused primary action | ⌘↵ | ⌘↵ | Enter | Button or swipe right |
| Send back or decline | ⌘⇧↵ | ⌘⇧↵ | `b` | Swipe left |
| Chat ⇄ Terminal | ⌘T | ⌘T | `t` | Thread segments |
| Move a queued message | Drag or Earlier and Later | Drag or Earlier and Later | Alt+↑ or Alt+↓ | Edit queue |
| Quote selected lines in a message | ⌘' | ⌘' or Ctrl+' | Q on a diff line | Hold a line |
| Find in terminal | ⌘F | ⌘F or Ctrl+Shift+F | Ctrl+Shift+F | — |
| Terminal drawer | ⌘J | ⌘J | Terminal pane | — |
| Sidebar and inspector | ⌘B and ⌘I | ⌘B and ⌘I | ListCycle and `i` | — |
| Destinations in order | ⌘1…⌘5 | ⌘1…⌘5 | `g h`, `g l`, `g c`, `g a`, `g s` | Tabs and Settings sheet |
| Back and forward | ⌘[ and ⌘] | ⌘[ and ⌘] | JumpBack | Back |
| Settings | ⌘, | ⌘, | `,` | Sheet |
| Stop the running turn | Esc | Esc | Esc | Stop or Esc |
| Stop all agent work on this computer | ⌘⎋ | ⌘⎋ | Ctrl-C twice | Stop in Live Activity |
| Help | ⌘/ | ⌘/ | `?` | — |

Escape dismisses an open menu or popover first. Leave text composition to the input method. While the terminal has input focus, pass keys through except for Find, Stop all and Activity. Keep a visible control for shortcuts reserved by the browser or OS. A shortcut or gesture starts the same confirmation as the button.

## Materials and tokens

Start in Auto on every platform. Follow the current system appearance, including changes while open. Treat light and dark as equal design targets. In the TUI read the terminal background when available and keep its own foreground and background in System. If the terminal gives no answer, use the existing dark fallback.

| Layer | Mac and iPhone | Web token | Rust TUI |
|---|---|---|---|
| Window | Window background or system grouped background | `--tr-surface-window` | Terminal ground |
| Grouped cell | Grouped form or secondary grouped background | `--tr-surface-cell` | Inset text |
| Raised control | System fill | `--tr-surface-raised` | Reverse on focus |
| Field | Text background or tertiary grouped background | `--tr-surface-field` | Underline |
| Floating chrome | System glass where available, regular material fallback | `--tr-surface-float` and `--tr-backdrop` | Box drawing |
| Thread, editor, canvas | Opaque text or system background | `--tr-surface-content` | Content paper |
| Terminal | Opaque terminal palette | `--tr-terminal-background` | Terminal paper |

Document titles and text stay on the content surface while editing. The tinted caret shows focus without a field fill or ring.

Keep content free of blur. Glass belongs to floating controls, menus and chrome. Classic uses opaque grouped surfaces. Reduce Transparency always selects the Classic rendering, preserving the saved choice.

[design/tokens.json](design/tokens.json) defines each color’s Apple semantic name or asset, light/dark web values and TUI role. Web names start with `--tr-` and use hyphens. Keep the `--so-*` compatibility names for one release while screens migrate.

| Roles | Meaning |
|---|---|
| `text.primary`, `text.secondary`, `text.tertiary`, `separator` | Body, supporting words, decoration and list separators. Reserve tertiary for marks that carry no information alone. |
| `tint`, `tint.action`, `tint.onAction` | Use the person’s Mac accent through `Color.accentColor` and `.tint`, blue on iPhone and web. Use contrast-adjusted action blue for links and filled buttons, with its paired label. |
| `selection`, `focus` | System selection and keyboard focus. On web use a tint wash for selection and a visible ring with a three-pixel halo. In the TUI use reversal and weight. |
| `status.needs`, `working`, `done`, `failed`, `neutral` | Yellow/amber for Needs you (blocked), blue for Working, green for Done, orange/red for Error; idle shows no glyph. Status keeps its meaning under every accent. |
| `diff.added`, `diff.removed` and their fills | Pair green and red with explicit + and − signs and readable text. |
| `presence.1`…`presence.8` | Stable person colors from the system palette. Always include initials or a name. |

Use WCAG AA contrast of at least 4.5:1 for normal text on its actual surface. Include selected text, syntax, terminal text and secondary information. Test system colors on the device as well as the numeric pairs in the generator. In the TUI preserve truecolor, 256, 16 and `NO_COLOR`. With color off, use the same words and distinguish focus and status through weight, shape, dimming and reversal.

## Themes

A theme is a layer on the native language. **System** is the default with no overrides. Apricot Press and Orchard Blush are warm, Fern Print is green, Salt Air is cool, Night Ferry is deep blue and Violet Index is violet. A theme can change only these values.

- Accent tint for actions, links and selection when Theme is selected.
- Button colors, shape and finish on iPhone and Mac.
- Opaque content tint for threads, canvases and editors.
- Terminal background, foreground, cursor, selection and the 16 ANSI slots in order from black through bright white.
- Syntax colors for keywords, strings, numbers, comments and functions.

Each named theme derives its window, card, raised and field surfaces from its own palette, the same ramp on every platform (`derivedSurfaces` in scripts/design-tokens.mjs). On the web it also derives its text, muted text, placeholders and separators (`derivedChrome`), each pair checked for contrast; Mac and iPhone take those from the platform for now. Toolbars, sheets, glass, status colors, presence, geometry, type and motion stay with the platform. System keeps the platform's own colors throughout. ANSI yellow belongs to terminal output. Cautions use neutral words and a concrete recovery action.

Auto resolves the scheme first. If the theme lacks that variant, take the named pair’s matching variant. Night Ferry uses Salt Air in light and keeps its own palette in dark. An explicit scheme uses the same rule. Preserve the original selection across switches. Unknown saved ids fall back to System. Reject missing pairs in source.

### Adding a theme

1. Add `design/themes/<id>.json` using a stable lowercase kebab id and a distinct display name. Start from [Salt Air](design/themes/salt-air.json). Provide `light` and/or `dark`. For a missing scheme set `pair` to an id that supplies it directly.
2. Each supplied variant must match [the themeable token schema](design/theme.schema.json). Provide every required value, including exactly 16 ANSI colors. Leave protected roles out. Use six-digit sRGB values in the source.
3. Run `node scripts/design-tokens.mjs`, the sync and contrast tests, and `npm run check:clean`. Inspect both variants in the gallery and verify system tint, Classic, reduced transparency and color-off output before adopting a palette in a client.

#### Optional Apple button settings

At the top level, add `"buttons": { "shape": "rounded", "style": "soft" }`. Shapes are `capsule` (default), `rounded` and `square`. Styles are `solid` (default), `soft` for an accent wash and `glass` for system glass. Reduce Transparency and older systems use solid buttons for glass.

Inside either `light` or `dark`, set any of `button.primary.fill`, `button.primary.text`, `button.secondary.fill`, `button.secondary.text`, `button.stop.fill` and `button.stop.text` to a `#RRGGBB` color. By default, solid and glass primary buttons darken the saved accent just enough for white text to reach 4.5∶1. Accents with relative luminance of 0.40 or higher keep their color and use black text. An explicit fill always stays as written. If a custom pair misses 4.5∶1, the label switches to black or white.

The Mac live file accepts the same dotted keys in `[themes.name]` or `[colors]`, for example `buttons.style = "glass"` and `dark.button.primary.fill = "#00626b"`. Omit the appearance prefix to set both.

### Settings → Appearance (specification)

| Setting | Choices and behavior |
|---|---|
| Color scheme | Auto by default, Light, Dark. Preview the selected scheme immediately. |
| Interface style | Glass or Classic. Default to system materials. Use solid groups when transparency is reduced or unavailable. The TUI keeps its solid frame. |
| Theme | A single-select gallery. Show System first. In each preview render **Aa** in the accent, a `~/` prompt on the selection fill, a cursor block and one row of 16 live ANSI swatches. Use the actual background, font and resolved variant. Put the name below. Mark the selected card with a check and expose its state to assistive technology. |
| Accent | System or Theme for a named theme. Choosing a theme uses its tint unless System is explicitly pinned. With the System palette the alternative is Ink, so the choices read System or Ink. Never offer a hex field. |
| Toolbar layout | **LATER**. Keep platform placement. |

Use arrow keys to move between cards, Space or Enter to select, and ordinary tap targets on touch screens. Reflow cards at narrow widths. Keep all names and the current selection readable without color. TUI previews use the same names, prompt, cursor and palette at the available depth. Use a text selection mark in `NO_COLOR`. Changing a theme preserves the independent interface style and color scheme.

### Onboarding — Customize the look (specification)

Use one optional step on Mac, iPhone, web and TUI. Reuse the Appearance choices, previews, resolution and per-device preferences. Start with Auto, system material, System theme and system tint. **Continue** keeps the displayed choices. Skip keeps the defaults. Back preserves the draft. Settings → Appearance reopens these choices. This is a specification for the pickers. The gallery previews are read-only and never save preferences.

## Type

Use system type throughout. On Apple use SF Pro, SF Mono and Dynamic Type. Web uses the system stack including `-apple-system` and `system-ui`, with `ui-monospace`, SF Mono, Menlo, Consolas and monospace for machine facts. Never bundle a font. Use the iPhone scale on narrow web. The TUI respects the terminal font.

| Role | iPhone pt | Mac pt and desktop web px | Use |
|---|---|---|---|
| Large title | 34 bold | 26 bold | Destination |
| Title 2 | 22 bold | 17 semibold | Card or document title |
| Headline | 17 semibold | 13 semibold | Row title |
| Body | 17 regular | 13 regular | Reading controls and sentences |
| Callout | 16 regular | 12 regular | Supporting sentence |
| Footnote | 13 regular | 11 regular | Facts |
| Caption | 12 regular | 10 regular | Times and counts |
| Mono | 13 | 12 | IDs, keys, paths, models, clocks, digests, diffs and tabular counts |
| Library body | 17, 1.5 line height, 65ch | 15, 1.6 line height, 68ch | Long reading |
| Terminal | User’s terminal font | 12 mono | Terminal panes |

Use the shared `--tr-type-*` scale on web and semantic `DesignTokens.type…` fonts on Apple. Existing web kit aliases retain their sizes until each component adopts the scale. Headings and status words stay in system sans. Use tabular digits where numbers change. Preserve scaling and wrapping. Web phone inputs start at 16px.

## Spacing, radii and elevation

Use a four-point grid with steps of 4, 8, 12, 16, 20, 24 and 32. Give inset groups 16pt side margins on iPhone, 20pt in Mac forms, 16px on web phones and 24px on desktop web. Aim for 28–32pt list rows on Mac and 44pt on iPhone. Touch targets are at least 44pt or 44 CSS pixels.

Use the system sheet radius. Groups use 10 on Mac and older iOS, system groups on OS 26. Cards use 12, fields 8 and composers 24 on desktop or 28 on phones. Buttons use the native capsule on iOS 26 and 6 on Mac. Separate content with fills. Reserve shadows for floating layers, with an 8px offset, 24px blur and black at 12% in light or 40% in dark.

## Status glyph vocabulary

[The vocabulary](design/vocabulary.json) supplies the exact words and marks. [Task status](docs/design/task-status.md) decides which headline applies. Read it once for each task, including in chat cards, notifications and CLI output. Keep a decorative icon hidden from screen readers when the adjacent word already names the state.

| Word or fact | SF Symbol | Web icon | TUI | Treatment |
|---|---|---|---|---|
| Needs you (Blocked) | questionmark (in filled yellow/amber circle) | status-needs | ? | Yellow/amber filled circle; bounces once on Mac when newly needed |
| Working (Planning or Building) | ellipsis (in filled blue circle) | status-working | ◐◓◑◒ | Blue filled circle |
| Error (Failed) | exclamationmark.triangle (in filled orange/red circle) | status-error | ✗ | Orange/red filled circle |
| Done (Ready or Complete) | checkmark (in filled green circle) | status-done | ✓ / ✔ | Green filled circle |
| Idle (Queued, Waiting, Stopped) | — | — | … / ■ | No glyph |
| Finished since last open | circle.fill | circle | • | Six-point tint mark on a thread or tab, cleared on open |
| Check passed, failed or running | checkmark, exclamationmark.triangle, ellipsis | status-done, status-error, status-working | ✓ ✗ ◐ | Show failing, warning, running, then passing facts |
| Permission needed | questionmark (in filled yellow/amber circle) | status-needs | ? | Open Manage Permissions |

Each of the four active status glyphs is drawn as a symbol inside a small filled circle using tokens from `design/tokens.json`; idle shows no glyph. Show static marks with reduced motion. Agent presence uses a 16pt provider mark with a six-point activity ring or the first letter in the TUI. People use 20pt initials. Preserve the actual check outcome when marking a task complete.

### Task progress

- **Status** describes the task now. Use one filled status circle beside the headline. When the agent needs an answer, put the question badge on its face in the soft yellow `surface.question` card. Lead with the question, keep the task title secondary and hide the stages.
- **Stages** show the actual path through Plan, Approval, Build, Checks and Review. Mark finished stages with bare checks, bold the current stage and name failures, pauses, skipped stages and offline data. Open the line for notes. Stack it when space is tight.
- **Steps** are the agent’s reported checklist. Use secondary checkmarks, a tint ring for the current step, a question badge while asking and dots for upcoming steps. Keep progress in tint, with yellow for a question. While waiting, show the paused step and count in one row that opens the list.

Reserve green for checks that passed or a finished job. Finishing an individual stage or step says nothing about the result of the checks.

## Motion, sound and haptics

| Token | Duration | Curve and use |
|---|---|---|
| fast | 160ms | Ease out on hover, press and glyph changes |
| quick | 200ms | Ease out when expanding a row or changing filters |
| page | 300ms | Ease out or SwiftUI snappy for paging from the arrow side and switching tabs |
| arrive | 420ms | SwiftUI smooth or cubic-bezier(.23,1,.32,1) for sheets, inspectors and the palette |

Commit state immediately. Avoid bounce. Only the working indicator loops. Reduce Motion zeroes durations and removes travel. Honor the OS setting on Apple and `prefers-reduced-motion` on web.

Use iPhone success feedback for Approve and Mark complete, a light impact for paging and the swipe threshold, and a warning when a Failed card arrives. Working and Done are silent. Mac and web have one optional chime for Needs you, off by default. Mac notifications use Notification Center. The TUI bell is off by default and limited to Needs you.

## Voice

Stay quiet until someone needs to act. Use sentence case, familiar nouns for destinations and specific verbs for buttons. Lead with what happened and what the person can do. “Checks passed on a1b2c3d. Review the change, then mark it complete.” If the title says Plan ready and the action says Review plan, omit any extra instruction to review it.

Use Review plan, Approve, Send back, Open result and Mark complete consistently. State risky effects in the verb, such as “Merge, skipping the rules.” Use ordinary words for permissions, requirements and saved work. Keep diagnostics and technical terms in details. Never ask for passwords or API keys in chat.

Show measured cost or say it was unmeasured. Never sum missing prices as $0. Show a stage and elapsed time instead of an estimated percentage. Distinguish Project checks from PR CI. Say when a result, file or check is missing. Preserve drafts, show the exact feedback being sent and make retry safe.

## Component mapping

| Concept | Mac | iPhone | Web | Rust TUI |
|---|---|---|---|---|
| Sidebar | NavigationSplitView, sidebar List, Projects and threads | TabView, split view on iPad | Left rail, bottom tabs on phones | Full, narrow or hidden list |
| Toolbar | Native toolbar with filter, presence and inspector | Large title with trailing actions | KPageHeader | Title, filter, initials |
| Grouped list | Grouped Form | Inset grouped List | KSettingsShell and KRow | Bold section and inset rows |
| Row | LabeledContent with 24pt tile | 29pt tile and trailing value | KRow, value and chevron | Label, value and › |
| Sheet | System sheet with Done | Detents, grabber and close button | KOverlay centered at 560px or bottom sheet | Framed overlay |
| Inspector | Native inspector | Push or sheet | Right panel, 320–460px | Optional third pane |
| Task card | Cell with title, answer, figure, facts, one prominent action and pager | Full width with swipe and haptic | Decision card and KFacts | Title, answer, checks and key hints |
| Thread | Chat and Terminal segments, optional split | Chat and Terminal segments | Chat and terminal panes | Thread pane with toggle |
| Composer | Rounded field, attachment menu, project and agent, mic and Send | Floats over keyboard | KComposer | Prompt and attachment picker |
| Library | LazyVGrid or Table | Thumbnail list or landscape grid | Grid or sortable table | Table of name, kind, project, author and date |
| Document editor | Native reader, comments inspector, shared web editor | Native reading and review, shared editor | Tiptap and Yjs with margin comments | Markdown and external editor |
| Slides | Full-screen presentation with presenter notes | Present and comment | Canvas studio | Paged outline |
| Permissions | Manage Permissions sheet with states and links to System Settings | Notifications and Local Network | Computer permissions and Open on the Mac | Permission rows |
| Settings | Settings scene with sidebar | Searchable grouped sheet | Grouped overview, KSettingsShell | Grouped list with local or console settings |
| Activity | Toolbar popover | Live Activity and Agents sheet | Rail popover | Expandable status line |
| Presence | Overlapping initials and provider marks | Navigation bar | Toolbar | Initials |
| Comments | Inspector with anchored replies | Sheet and swipe to resolve | Margin comments | Line notes |
| Approvals | Primary action with step-up sheet | Button or swipe with confirmation | KApprove and approval form | Enter and inline confirmation |
| Empty state | ContentUnavailableView | ContentUnavailableView | KEmpty with one action | Quiet line and key hint |
| Search | Searchable sidebar and palette | Search tab | Palette and search page | Filter and palette |

Use one icon family with consistent strokes on a 24-unit web grid. Use SF Symbols on Apple and the TUI’s character set in the terminal. On a task question, fill the recommended answer and label it Recommended. Keep the consequence and any irreversible confirmation visible. Elsewhere a recommendation alone does not make a primary action.

### Fields, approvals and overlays

Label each field, connect its error and keep the entered value. In a sheet, contain keyboard focus and return it on dismissal. Keep deviations and risky access visible before consent. Routine settings can share a disclosure. Bind approval to exactly what was shown, reject stale proposals and prevent duplicate work. Chat must use the same saved action or link to its control and state what remains.

## How the language is maintained

- Edit the token source, theme files and vocabulary under `design/`. Run `node scripts/design-tokens.mjs`. Commit the generated CSS, TypeScript vocabulary, shared Swift file and color catalog, and Rust `theme_defaults.rs`. Never patch generated outputs.
- Web uses `src/design/tokens.css` and Tailwind aliases in `theme.css`. Load `themes.css` with named previews. Import kit controls through `src/browser/ui/kit/index.js`. Server HTML uses `src/server/kit.ts`. Swift imports ToolrollSharedUI. The Rust theme module owns terminal capability detection.
- Run the sync, contrast, design lint, plain-words and one-vocabulary tests. `npm run check:clean` runs the design lint. Use `node scripts/design-lint.mjs --list` to locate raw colors, direct kit imports and competing primary actions. Lower existing counts as they fall. Chrome overrides always fail.
- Add each kit export to the gallery with realistic examples. Inspect [/kits?theme=light](/kits?theme=light) and [/kits?theme=dark](/kits?theme=dark) in Toolroll’s Canvas, alongside the changed screens at 1440×900 and 390×844. Check keyboard navigation, scaling, long text, empty and failure states, focus, touch targets and fixed controls. Record before and after evidence. A person closes review requests.
- Check that first paint stays within budget. Automated Canvas capture on every PR is follow-up work. Keep the simplicity pass in task acceptance and review. Remove duplicate words and steps without hiding a risk or a recovery path.
