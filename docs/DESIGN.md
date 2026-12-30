# Toolroll design language

Use native controls, materials, navigation and accents on Mac, iPhone,
web and the Rust terminal UI (TUI). Keep the same nouns, verbs, shortcuts
and meanings. See [product principles](PRODUCT.md) and the [web kit](/kits).
The mappings below are targets for screens as they change. Aim for the
care in Raycast, Arc, Linear and Vercel. Start with neutral surfaces,
ink for text and one accent for actions.

## Polish bar

Include this pass in task acceptance and review. Can a first-time user tell
what happened and what to do next at a glance? Remove a word, field or step
wherever the answer stays clear.

| Send it back when… | What to change |
|---|---|
| A heading, badge and footer repeat the same instruction, or two filled buttons compete. | Give the outcome once and one specific primary action. **Plan ready** and **Review plan** are enough. |
| A card contains another card, every row has an outline, or labels drift between rows. | Group by fill, spacing and weight. Align values and actions. Keep containers and resting controls free of outlines. Use separators only inside lists and tables. |
| A dot, color or jargon is the only clue. | Pair one meaningful symbol with the same plain words everywhere. Remove decorative badges and dots. |
| A passing check hides a failed one, or opening details changes what someone thinks they’re approving. | Keep the decision, deviations and risks visible. Move only secondary facts into the relevant disclosure. |
| A long title pushes a button off screen, a short action wraps, or the keyboard covers Send. | Wrap content, stack controls, keep short actions on one line and reserve space for fixed controls and arriving data. |
| An empty page has no next step, a refusal clears a draft, or retry sends twice. | Give one way forward. Keep the input, explain the failure in place and make retry safe. |
| Focus disappears, a tap needs precision or a screen moves before it responds. | Make every action keyboard accessible. Keep focus visible, respect touch sizes and commit changes immediately. |

Inspect the actual screens and [light](/kits?theme=light) and
[dark](/kits?theme=dark) kits in Toolroll’s Canvas at **1440×900** and
**390×844**. Check text scaling, keyboard and touch, long content, empty
states, failures, reduced motion and contrast. Follow a result through
inspection, feedback and revision. Record the concrete problem and what
changed in before and after evidence. A person closes review requests.

## Information architecture

| Destination | Contents | Desktop route | Phone and terminal |
|---|---|---|---|
| Home | Needs you, Working, Done, then Roadmap and Archive | `/`, `/roadmap`, `/archive` | For you on iPhone and the default terminal list pane |
| Library | Pages, Decks, Canvases, Reports, References, Files. Filter by project, kind, author, state or update time. | `/library` | Searchable terminal list with Open in editor |
| Chat | Lead, team, direct and run threads | `/chat`, with `/term` for the terminal view | Lead and Threads on iPhone and the terminal thread pane |
| Agents | Fleet, flows, schedules and project model choices | `/agents`, `/agents/live`, `/flows` | Threads on iPhone and the terminal live fleet |
| Settings | General, Projects, Agents and models, Computers, Integrations, People, Approvals, Notifications, Appearance, About | Settings scene or `/settings/*` | Toolbar sheet and palette command |

Filter Home, Library and Chat by project in the desktop sidebar or phone
title menu. Manage projects in Settings or the command palette. Chat and
Terminal are views of one thread. Switching views keeps the conversation.

Use split views on Mac, iPad and desktop web. Narrow web keeps a stack per
tab (Home, Library, Chat, Agents), a Search tab for the palette and Settings
in the toolbar. The TUI has a list, thread and optional inspector. Keep the
classic screen for screen readers.

### iPhone tabs

Use the system bar in this order.

1. **For you** puts decisions first, with the attention count, filters and Settings.
2. **Lead** keeps its conversation and draft.
3. **Threads** groups direct chats and agent tasks under **Waiting for you**, **Busy** and **Finished**.
4. **Roadmap**.

Across tabs, one button opens a thread. Keep the face, written status and
last activity together. Show progress segments only for reported steps.
Omit untrusted tool details. An answer is sent when the Mac accepts it,
received when the agent gets the turn and used when the turn succeeds.

Open threads in Threads. Back names and restores the source tab, as does
an edge swipe. Returning to Threads keeps the conversation open. Tap again
for the list. With Reduce Motion, cross-fade without travel.

### Shared keyboard model (target)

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

Default to Auto. Follow system changes live and give light and dark equal
care. In System, preserve the terminal’s foreground and background. Read its
background to pick the scheme, falling back to dark.

| Layer | Mac and iPhone | Web token | Rust TUI |
|---|---|---|---|
| Window | Window background or system grouped background | `--tr-surface-window` | Terminal ground |
| Grouped cell | Grouped form or secondary grouped background | `--tr-surface-cell` | Inset text |
| Raised control | System fill | `--tr-surface-raised` | Reverse on focus |
| Field | Text background or tertiary grouped background | `--tr-surface-field` | Underline |
| Floating chrome | System glass where available, regular material fallback | `--tr-surface-float` and `--tr-backdrop` | Box drawing |
| Thread, editor, canvas | Opaque text or system background | `--tr-surface-content` | Content paper |
| Terminal | Opaque terminal palette | `--tr-terminal-background` | Terminal paper |

Keep editing on opaque content. A tinted caret marks focus in titles and
text without a field fill or ring. Reserve glass for floating controls, menus and toolbars. Classic uses
opaque groups. Reduce Transparency forces Classic without changing the saved choice.

[Tokens](../design/tokens.json) map Apple names and assets to web colors
and TUI roles. Use hyphenated `--tr-` names. Retain `--so-*` aliases for
one release during migration.

| Roles | Meaning |
|---|---|
| `text.primary`, `text.secondary`, `text.tertiary`, `text.needs`, `separator` | Body, supporting words, decoration, the words on a decision that say it waits for you, and list separators. Reserve tertiary for marks that carry no information alone. |
| `tint`, `tint.action`, `tint.onAction` | Use the person’s Mac accent through `Color.accentColor` and `.tint`, blue on iPhone and web. Use contrast-adjusted action blue for links and filled buttons, with its paired label. |
| `selection`, `focus` | System selection and keyboard focus. On web use a tint wash for selection and a visible ring with a three-pixel halo. In the TUI use reversal and weight. |
| `status.needs`, `working`, `done`, `failed`, `neutral` | Keep [status glyphs](#status-glyph-vocabulary) independent of the accent. Use ink for ordinary requests and cautions. |
| `diff.added`, `diff.removed` and their fills | Pair green and red with explicit + and − signs and readable text. |
| `presence.1`…`presence.8` | Stable person colors from the system palette. Always include initials or a name. |

Use WCAG AA contrast of at least 4.5:1 for normal text on its actual surface. Include selected text, syntax, terminal text and secondary information. Test system colors on the device as well as the numeric pairs in the generator. In the TUI preserve truecolor, 256, 16 and `NO_COLOR`. With color off, use the same words and distinguish focus and status through weight, shape, dimming and reversal.

## Themes

**System** leaves platform colors intact. [Named themes](../design/themes/)
can set only action, link and selection tint, Apple button appearance,
opaque editor, thread and canvas backgrounds, terminal colors (background,
foreground, cursor, selection and 16 ANSI slots from black to bright white), and syntax
colors for keywords, strings, numbers, comments and functions.

The [generator](../scripts/design-tokens.mjs) derives window, card, raised
and field fills on all platforms (`derivedSurfaces`). Web also derives text,
muted text, placeholders and separators with contrast checks (`derivedChrome`).
Apple uses system values for those. Keep toolbars, sheets, glass, status,
presence, geometry, type and motion native. Reserve ANSI yellow for terminal
output. Give cautions neutral wording and a concrete recovery action.

Resolve Auto or the explicit scheme first. Use the paired theme for a missing
variant (Night Ferry uses Salt Air in light). Preserve the selection across
switches. Unknown saved IDs fall back to System.

### Adding a theme

1. Copy [Salt Air](../design/themes/salt-air.json) to `design/themes/<id>.json`.
   Give it a stable lowercase hyphenated ID and unique name. Supply light,
   dark or both. Reject missing variants unless `pair` supplies them directly.
2. Follow the [schema](../design/theme.schema.json). Include all required
   colors in six-digit sRGB, exactly 16 ANSI entries and no protected roles.
3. [Regenerate and check](#how-the-language-is-maintained). Inspect both
   variants in the gallery, system tint, Classic, reduced transparency and
   color-off output before adoption.

#### Optional Apple button settings

Set top-level `buttons.shape` to `capsule` (default), `rounded` or `square`.
Set `buttons.style` to `solid` (default), `soft` (accent wash) or `glass`
(solid on older systems or with Reduce Transparency).

In either variant, set `fill` or `text` on `button.primary`, `button.secondary`
or `button.stop` using dotted keys. Solid and glass primary fills darken
just enough for white text at 4.5:1. At luminance ≥0.40, keep the accent
and use black. Preserve explicit fills. If contrast fails, switch the label
to black or white.

Mac live settings accept the same keys in `[themes.name]` or `[colors]`,
such as `buttons.style = "glass"` and `dark.button.primary.fill = "#00626b"`.
Omit the scheme prefix for both.

### Settings → Appearance (specification)

| Setting | Choices and behavior |
|---|---|
| Color scheme | Auto by default, Light, Dark. Preview the selected scheme immediately. |
| Interface style | Glass or Classic. Default to system materials. Use solid groups when transparency is reduced or unavailable. The TUI keeps its solid frame. |
| Theme | A single-select gallery. Show System first. In each preview render **Aa** in the accent, a `~/` prompt on the selection fill, a cursor block and one row of 16 live ANSI swatches. Use the actual background, font and resolved variant. Put the name below. Mark the selected card with a check and expose its state to assistive technology. |
| Accent | System or Theme for a named theme. Choosing a theme uses its tint unless System is explicitly pinned. With the System palette the alternative is Ink, so the choices read System or Ink. Never offer a hex field. |
| Toolbar layout | Keep platform placement. Custom layouts are a future option. |

Move with arrows and select with Space, Enter or a tap. Reflow on narrow
screens. Names and selection must read without color. Match the preview in
the TUI at the available color depth, with a text mark in `NO_COLOR`.
Keep scheme and interface style independent of theme.

### Onboarding — Customize the look (specification)

Offer one optional Appearance step per device on every platform. Reuse
the picker, previews and defaults (Auto, system material, theme and tint).
**Continue** saves the displayed choices. **Skip** keeps defaults. **Back**
keeps the draft. Reopen in Settings → Appearance. Kit previews never save.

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

Use a four-point grid with steps of 4, 8, 12, 16, 20, 24 and 32. Give inset groups 16pt side margins on iPhone, 20pt in Mac forms, 16px on web phones and 24px on desktop web. On one page the text, cards, live panel, composer and dock all start and end at that same margin; Mac pages use one 800pt column with 24pt margins. Inside the live panel, words, separators and chevrons keep a card's 16pt inset. Aim for 28–32pt list rows on Mac and 44pt on iPhone. Touch targets are at least 44pt or 44 CSS pixels. Desktop web buttons are 32px high.

Use continuous corners and `DesignTokens.Radius` on Apple platforms. On iPhone and iPad use 8pt for small elements,
18pt for fields, 20pt for cards and 28pt for composers and shelves. On Mac use 6, 10, 14 and 24pt respectively.
For a box inside another box, subtract the padding from the outer radius, with the small radius as the minimum.
System lists, sheets and native buttons keep their system shape.

Separate content with fills. Reserve shadows for floating layers, with an 8px offset, 24px blur and black at 12% in light or 40% in dark.

## Status glyph vocabulary

[The vocabulary](../design/vocabulary.json) supplies the exact words and marks. Use [taskStatusOf](../src/task-status.ts) for the headline, sentence and action across screens, chat, notifications and CLI output. See the [status examples](design/task-status.md). Keep a decorative icon hidden from screen readers when the adjacent word already names the state.

| Word or fact | SF Symbol | Web icon | TUI | Treatment |
|---|---|---|---|---|
| Needs you (Blocked) | questionmark | status-needs | ? | Yellow circle. Bounce once on Mac for a new request |
| Working (Planning, Building, Checking or Reviewing) | ellipsis | status-working | ◐◓◑◒ | Blue filled circle |
| Error (Failed) | exclamationmark.triangle | status-error | ✗ | Red filled circle |
| Done (Ready or Complete) | checkmark | status-done | ✓ / ✔ | Green filled circle |
| Idle (Queued, Waiting, Stopped) | — | — | … / ■ | No glyph |
| Finished since last open | circle.fill | circle | • | Six-point tint mark on a thread or tab, cleared on open |
| Check passed, failed or running | checkmark, exclamationmark.triangle, ellipsis | status-done, status-error, status-working | ✓ ✗ ◐ | Show failing, warning, running, then passing facts |
| Permission needed | questionmark | status-needs | ? | Open Manage Permissions |

Use small filled symbols for active states and static marks with reduced
motion. Agent presence uses a 16pt provider mark with a six-point activity
ring or the first letter in the TUI. People use 20pt initials.

### Task progress

- **Status** describes the task now. Use one filled status circle beside the headline. For an agent’s question, place the question mark on its face against soft yellow `surface.question`. Lead with the question, keep the task title secondary and hide the stages.
- **Stages** show the actual path through Plan, Approval, Build, Checks and Review. Mark finished stages with bare checks, bold the current stage and name failures, pauses, skipped stages and offline data. Open the line for notes. Stack it when space is tight.
- **Steps** are the agent’s reported checklist. Use secondary checkmarks, a tint ring for the current step, a question mark while asking and small placeholders for upcoming steps. Keep progress in tint, with yellow for a question. While waiting, show the paused step and count in one row that opens the list.

Reserve green for checks that passed or a finished job. Finishing an individual stage or step says nothing about the result of the checks.

## Motion, sound and haptics

| Token | Duration | Curve and use |
|---|---|---|
| fast | 160ms | Ease out on hover, press and glyph changes |
| quick | 200ms | Ease out when expanding a row or changing filters |
| page | 300ms | Ease out or SwiftUI snappy for paging from the arrow side and switching tabs |
| arrive | 420ms | SwiftUI smooth or cubic-bezier(.23,1,.32,1) for sheets, inspectors and the palette |

Reserve bounce for a new Mac request. Only the working indicator loops. Reduce Motion zeroes durations and removes travel. Honor the OS setting on Apple and `prefers-reduced-motion` on web.

Use iPhone success feedback for Approve and Mark complete, a light impact for paging and the swipe threshold, and a warning when a Failed card arrives. Working and Done are silent. Mac and web have one optional chime for Needs you, off by default. Mac notifications use Notification Center. The TUI bell is off by default and limited to Needs you.

## Voice

Use calm, plain English and sentence case. Name destinations with familiar
nouns and buttons with specific verbs. Use **Review plan**, **Approve**,
**Send back**, **Open result** and **Mark complete** consistently. Name the
risk in the action, as in “Merge, skipping the rules.” Keep diagnostics in
details. Never ask for passwords or API keys in chat.

Show stage and elapsed time instead of a guessed percentage. Separate
**Project checks** from **PR CI**. Name missing files, results and checks.
Show how much of a cost was measured. Never count an unknown price as $0.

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

### Fields and overlays

Label each field, connect its error and keep the value. In a sheet, contain
keyboard focus and return it on dismissal. Use quiet secondary buttons.
For irreversible actions use explicit confirmation and red text on web.

### Approval

Show the outcome, the act and the terms together. Keep password instructions
in the expanded review. Unchanged routine settings can share one clearly
labelled disclosure before **Approve**. Bind the entire contents to the
approval. Use [the shared approval rules](../src/design/kit.ts) for the
prompt. The server checks [authority](SECURITY.md#who-can-approve) again
on submission. Reject stale proposals and prevent double submission.

### Chat and revisions

Offer each action as a proposal using the same saved operation or link to
its existing control. Say what remains to be done after following a link.
Keep the task and result identity and show the exact feedback before sending.
Verify both directions. A chat action must appear on the relevant screen,
and a change there must reach chat.

## How the language is maintained

- Edit [tokens](../design/tokens.json), themes and [vocabulary](../design/vocabulary.json)
  under `design/`. Run `node scripts/design-tokens.mjs`. Commit the generated
  CSS, TypeScript vocabulary, shared Swift file and color catalog, and Rust
  `theme_defaults.rs`. Never patch generated outputs.
- Web uses `src/design/tokens.css`, Tailwind aliases in `theme.css` and
  `themes.css` for named previews. Import kit controls through
  `src/browser/ui/kit/index.js`. Server HTML uses `src/server/kit.ts`.
  Swift imports ToolrollSharedUI. Rust’s theme module detects terminal capabilities.
- Add each kit export to the gallery with realistic examples. Run sync,
  contrast, design lint, plain-words and one-vocabulary tests. Check the
  [first paint budget](TESTING.md#phone-speed-budget). Automatic Canvas
  capture on every pull request is future work.
- `npm run check:clean` includes design lint. Use `node scripts/design-lint.mjs --list`
  to find raw colors, direct kit imports and competing primary actions.
  Lower existing counts as they fall. Chrome overrides always fail.
