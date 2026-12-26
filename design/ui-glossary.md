# UI glossary

The names we use for interface patterns, so a screenshot, a brief and a review all say the same thing. Each entry: the
name, what it is, and where Toolroll uses it on each platform. [docs/DESIGN.md](../docs/DESIGN.md) holds the rules; design/vocabulary.json holds
the words people read; this file holds the words builders and reviewers use. Add a pattern here when a spec needs one.

## Navigation and chrome

| Name | What it is | Toolroll |
|---|---|---|
| Navigation bar, inline title | Small centered or leading title in the bar, no large title | iPhone For you, Lead, Roadmap (SwiftUI `.navigationBarTitleDisplayMode(.inline)`) |
| Title menu | The title opens a menu with a chevron (`toolbarTitleMenu`) | iPhone For you: project scope; Macs when several |
| Navigation subtitle | One quiet line under the title (iOS 26 `navigationSubtitle`) | "Demo", "Reconnecting…", the Mac's name with several Macs |
| Toolbar glass group | Grouped icon buttons on Liquid Glass at a bar's edge | iPhone For you trailing: More, Settings; Mac task toolbar |
| Floating tab bar | iOS 26 glass tab bar above content, with badges | iPhone with For you, Lead, Threads, Roadmap; monochrome badge |
| Bottom accessory | A control docked above the tab bar | iPhone For you composer |
| Sidebar (source list) | Mac/iPad leading column of destinations and sections | Mac sidebar: Work, Roadmap, …; Needs you N, Threads N |
| Sheet, detents | Modal card at medium/large height, drag indicator | iPhone decision sheets (`.presentationDetents([.medium, .large])`) |
| Full-screen cover | Modal that hides the tab bar | iPhone swipe deck |

## Content

| Name | What it is | Toolroll |
|---|---|---|
| Inset grouped list | Rounded groups inset from the edges on a grouped background | iPhone Needs you, Settings |
| Section header with count | Plain header, count as a quiet trailing number | "Needs you 3" (numericText, rolls down) |
| Live thread card | Agent face and status, title, activity and signal age. A reported plan adds progress. The whole row opens the thread. | iPhone For you, Lead and Threads |
| Thread groups | Waiting for you, Busy, Finished | iPhone Threads |
| Agent face | Arch for Lead, hexagon for Codex, starburst for Claude, star for Gemini and a neutral shape for other agents. Pair the symbol with a written status. | Thread cards and conversation headers |
| Message receipt | One line under the sent text tracks acceptance, receipt, completion or a problem with the same message. | Lead and thread conversations |
| Workflow review | Title and project, grouped facts, then one numbered list of steps. Actions stay visible while the review scrolls. | Web drawer, Mac grouped form with footer, iPhone inset grouped list with toolbar |
| Work row | Status glyph · title (body medium, ≤2 lines) · metadata (footnote secondary "project · age") · summary · chevron | Tasks and asks in Needs you on every platform |
| Folded work row | One quiet line for a group of finished steps in the Lead chat ("Read 3 tasks, checked the queue"), a chevron, details in place. A failed step stands under it with the Error glyph. No check marks. | Lead chat on every platform |
| Live row | The last line while the Lead works: live mark (three slanted bars), what it is reading by name, and the time so far | Lead chat on every platform |
| Status glyph | SF Symbol inside a small filled circle (Working blue dots, Needs you yellow question mark, Error red triangle, Done green check; idle shows none) | One definition in `ToolrollSharedUI.StatusGlyph` and web `RowStatusGlyph` |
| Thread pane | Rounded card with 1px separator hairline, 6pt gap between panes, SF Symbol + semibold name + secondary folder, tertiary when unfocused, trailing split/zoom/close on focus or hover | Mac thread, terminal, CLI session, and document panes |
| Card (raised fill) | Grouped content on the raised fill, no outline | Mac task page cards, web approval card |
| Field (contrast fill) | Text input defined by its fill, never an outline ([Fields and overlays](../docs/DESIGN.md#fields-and-overlays)) | Mac `ToolrollPalette.field`, web `--tr-surface-input`, iPhone tertiarySystemFill |
| Composer | Rounded field + attach + model/project + send arrow | Lead chat, For you, direct threads, task steer |
| Done toast | Glass capsule with a drawn checkmark, ~1 s, then advances | Approve / Accept / workflow decisions |

## Controls

| Name | What it is | Toolroll |
|---|---|---|
| Segmented control | 2–4 exclusive options in one capsule | iPhone For you: Needs you / All |
| Prominent capsule button | Filled, tinted, capsule (`.borderedProminent` + `.capsule`) | The one primary act per surface: Approve, Accept result |
| Bordered capsule button | Quiet capsule (`.bordered`) | Secondary act beside a primary: Send back, Change plan |
| Menu (ellipsis) | `ellipsis.circle` menu for the rarely used acts | Decline, Send back, Open pull request |
| Face ID glyph | `faceid` symbol on a button that signs with the passkey | Approve and build, workflow Approve |
| Filter menu | Icon menu holding status and sort | iPhone For you (status, sort) |

## Words for review

- "Defined by contrast": an element reads by its fill against what's behind it, in light and dark.
- "Quiet": secondary label color, smaller type style, no emphasis.
- "One primary": a surface has at most one prominent button.
- "Sentence case": buttons and labels on screen; macOS menu items keep title case.
