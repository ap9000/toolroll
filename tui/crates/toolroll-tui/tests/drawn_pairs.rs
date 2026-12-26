//! The colour pairs the screen actually draws, found by drawing it (common/pairs.rs, which every test that draws a
//! screen also calls): here every item on every tab, every layout (list full, rail, hidden; one, two and four panels;
//! zoomed; the list on the right; no key bar; compact), toasts, and dialogs, each at three sizes. Every pair found must
//! be one theme::DRAWN_PAIRS (or CODE_ACCENT_ON, SAME_ROLE_DRAWN) lists, and a colour that is no role fails.
mod common;
use common::{answer, key, pairs, parse};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::collections::BTreeSet;
use toolroll_fake_engine as fake;
use toolroll_tui::app::{App, Effect, Msg, Tab, Tone};
use toolroll_tui::theme::{self, Depth, Paint, Role, Theme, ThemeName};

const NOW: i64 = 1_794_657_852;

const SIZES: [(u16, u16); 3] = [(160, 44), (100, 30), (60, 20)];

/// The scenario's workbench with `select` selected, as a person reaches it.
fn on(select: &str) -> App {
    let mut app = App::new(false, Some("/home/me/shop".into()));
    app.now = NOW;
    let fx = app.update(Msg::Work(Ok(parse(fake::scenario_work()))));
    answer(&mut app, fx);
    let at = app.items.iter().position(|i| i.id == select).unwrap();
    while app.selected < at {
        let fx = app.key(key('j'));
        answer(&mut app, fx);
    }
    app
}

fn keys(app: &mut App, keys: &str) {
    for c in keys.chars() {
        let k = match c {
            '\t' => KeyEvent::new(KeyCode::Tab, KeyModifiers::NONE),
            '\n' => KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            c => key(c),
        };
        let fx = app.key(k);
        answer(app, fx);
    }
}

/// Every scene, by name: each item on each tab, each layout, toasts and dialogs.
fn scenes() -> Vec<(String, App)> {
    let items = ["t-ask", "t-done", "t-live", "t-rate", "t-old"];
    let mut out = vec![];
    for select in items {
        for tab in [Tab::Live, Tab::Steps, Tab::Diff, Tab::Terminal] {
            let mut app = on(select);
            while app.tab != tab {
                keys(&mut app, "\t");
            }
            out.push((format!("{select} {tab:?}"), app));
        }
        // Layouts: the list as a rail and hidden, two and four panels, zoomed.
        for (name, k) in [
            ("rail", "b"),
            ("hidden", "bb"),
            ("two", "V"),
            ("four", "VV"),
            ("zoom", "z"),
            ("four zoomed", "VVz"),
        ] {
            let mut app = on(select);
            keys(&mut app, k);
            out.push((format!("{select} {name}"), app));
        }
        // The list on the right; no key bar and compact.
        let mut right = on(select);
        right.prefs.settings.list_side = toolroll_tui::viewstate::Side::Right;
        out.push((format!("{select} right"), right));
        let mut bare = on(select);
        bare.prefs.settings.key_bar = false;
        bare.prefs.settings.density = toolroll_tui::settings::Density::Compact;
        out.push((format!("{select} no key bar, compact"), bare));
        // Toasts: said and refused.
        for tone in [Tone::Said, Tone::Refused] {
            let mut app = on(select);
            app.status = Some((tone, "Saved: a toast's words.".into()));
            out.push((format!("{select} toast {tone:?}"), app));
        }
    }
    // Dialogs, opened as a person opens them (the rest are drawn by the suites that open them, which check too).
    for (select, k) in [
        ("t-live", "?"),
        ("t-live", "L"),
        ("t-live", ":"),
        ("t-live", "n"),
        ("t-live", "T"),
        ("t-live", "s"),
        ("t-live", "x"),
        ("t-live", "X"),
        ("t-live", "/"),
        ("t-live", "q"),
        ("t-live", "?s"),
        ("t-live", "A"),
        ("t-ask", "1"),
        ("t-ask", "2"),
        ("t-done", "a"),
        ("t-done", "aa"),
        ("t-done", "r"),
        ("t-rate", "r"),
        ("t-done", "\t\t\tc"),
        ("t-live", "t"),
    ] {
        let mut app = on(select);
        keys(&mut app, k);
        out.push((format!("{select} keys {k:?}"), app));
    }
    out
}

#[test]
fn every_pair_the_screen_draws_is_one_the_contrast_check_reads() {
    let mut found = BTreeSet::new();
    for (name, mut app) in scenes() {
        for (w, h) in SIZES {
            // Drawn first in its own theme, as a person sees it: whatever the screen keeps between frames (laid-out
            // lines) must follow a change of theme, never carry the old one's colours.
            let mut term =
                ratatui::Terminal::new(ratatui::backend::TestBackend::new(w, h)).unwrap();
            term.draw(|f| toolroll_tui::view::draw(f, &mut app))
                .unwrap();
            let drawn = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                pairs::check(&mut app, w, h)
            }));
            match drawn {
                Ok(p) => found.extend(p),
                Err(_) => panic!("scene {name} at {w}x{h} (above)"),
            }
        }
    }
    // The table isn't padding: most of it is drawn by these scenes.
    let table = pairs::checked();
    assert!(
        found.len() * 3 >= table.len() * 2,
        "{} of {}: {found:?}",
        found.len(),
        table.len()
    );
}

/// The built-in themes' own colours, as drawn (true colour, and quantized at 256): the pairs that fall short.
fn short_pairs(t: &Theme) -> Vec<String> {
    let resolve = |r: Role| match t.palette.get(r) {
        Paint::Rgb(c) => Some(c),
        Paint::Terminal => None,
    };
    let mut out = vec![];
    for &(fg, bg, floor) in theme::DRAWN_PAIRS {
        if let (Some(f), Some(b)) = (resolve(fg), resolve(bg)) {
            for (f2, b2, at) in [(f, b, "true"), (f.quantized256(), b.quantized256(), "256")] {
                let c = f2.contrast(b2);
                if c < floor {
                    out.push(format!(
                        "{:?} {fg:?} on {bg:?} {at}: {c:.2} < {floor}",
                        t.name
                    ));
                }
            }
        }
    }
    // Code's accent on the backgrounds code is drawn on.
    if t.name.named().is_none() && resolve(Role::Paper).is_some() {
        let a = t.code_accent();
        for &(bg, floor) in theme::CODE_ACCENT_ON {
            if let Some(b) = resolve(bg) {
                for (f2, b2, at) in [(a, b, "true"), (a.quantized256(), b.quantized256(), "256")] {
                    let c = f2.contrast(b2);
                    if c < floor {
                        out.push(format!(
                            "{:?} code accent on {bg:?} {at}: {c:.2} < {floor}",
                            t.name
                        ));
                    }
                }
            }
        }
    }
    out
}

#[test]
fn the_built_in_themes_keep_every_floor_as_drawn() {
    let mut all = vec![];
    for name in [ThemeName::Light, ThemeName::Dark, ThemeName::HighContrast] {
        let (t, _) = Theme::build(name, Depth::TrueColor, None, &[]);
        all.extend(short_pairs(&t));
    }
    // Named palettes also draw five syntax colours, checked by Theme::problem.
    for choice in theme::THEMES.iter().filter(|t| t.id != "system") {
        for (dark, bg) in [
            (true, theme::Rgb(0, 0, 0)),
            (false, theme::Rgb(255, 255, 255)),
        ] {
            let t = Theme::build(ThemeName::Named(choice.id), Depth::TrueColor, Some(bg), &[]).0;
            let c = choice.colors(dark);
            for (role, rgb) in [
                (Role::Ground, c.terminal_background),
                (Role::Paper, c.surface_content),
                (Role::Ink, c.terminal_foreground),
                (Role::Selection, c.terminal_selection),
            ] {
                assert_eq!(
                    t.palette.get(role),
                    Paint::Rgb(rgb),
                    "{} {role:?}",
                    choice.id
                );
            }
            all.extend(short_pairs(&t));
            if let Some(problem) = t.problem(None) {
                all.push(format!("{} dark={dark}: {problem}", choice.id));
            }
        }
    }
    assert!(all.is_empty(), "{all:#?}");
}

/// Reuse each loaded screen across account changes, including any cached lines.
fn account_screens() -> Vec<(&'static str, App)> {
    use toolroll_tui::app::Mode;
    let mut screens = vec![("empty", common::app_on(fake::empty_work()))];
    for (name, id, input) in [
        ("live", "t-live", ""),
        ("steps", "t-live", "\t"),
        ("diff", "t-done", "\n"),
        ("review", "t-done", "\nrKeep the existing column order."),
        ("panes", "t-live", "VV"),
        ("chat", "t-live", "C"),
        ("compose", "t-live", "nCheck the exported totals"),
        ("commands", "t-live", ":"),
        ("filter", "t-live", "/test"),
        (
            "review-confirm",
            "t-done",
            "\nrKeep the existing column order.\n",
        ),
        ("settings", "t-live", "?s"),
        ("agents", "t-live", "A"),
    ] {
        let mut app = on(id);
        keys(&mut app, input);
        if app.agents_screen.is_some() {
            app.update(Msg::Agents(Ok(parse(fake::fixture("agents.json")))));
            app.update(Msg::Models(Ok(parse(fake::fixture("models.json")))));
        }
        screens.push((name, app));
    }
    let mut terminal = on("t-done");
    terminal.tab = Tab::Terminal;
    let mut pane = toolroll_tui::term::Pane::opening("t-done".into(), 2);
    pane.hello(80, 24, false);
    pane.output(b"Checking totals\r\n\x1b[32mPassed\x1b[0m\r\n\x1b[38;2;80;160;250mDone\x1b[0m");
    terminal.term = Some(pane);
    screens.push(("terminal", terminal));

    let mut thread = on("t-ask");
    thread.update(Msg::Threads(Ok(parse(fake::fixture("live-threads.json")))));
    common::select(&mut thread, fake::THREAD);
    thread.update(Msg::Thread(
        fake::THREAD.into(),
        Ok(parse(fake::fixture("live-session-window-thread.json"))),
    ));
    thread.mode = Mode::ThreadReply(fake::THREAD.into(), "Please keep the summary short.".into());
    screens.push(("thread", thread));

    let mut settings = on("t-done");
    settings.mode = Mode::Settings;
    settings.theme_cursor = Some(1);
    screens.push(("themes", settings));
    let mut fleet = on("t-live");
    toolroll_tui::fleet::open(&mut fleet);
    screens.push(("fleet", fleet));
    let mut handoff = on("t-live");
    toolroll_tui::handoff::open(&mut handoff);
    screens.push(("handoff", handoff));
    let mut directions = on("t-live");
    directions.mode = Mode::Directions(toolroll_tui::directions::DirectionsModal {
        adding: true,
        draft: "Preserve the existing column order when exporting orders. ".repeat(4),
        error: Some("Couldn't save this direction. Try again.".into()),
        ..Default::default()
    });
    screens.push(("directions", directions));
    screens
}

#[test]
fn account_themes_cover_the_entire_frame() {
    use ratatui::style::Color;
    use theme::Rgb;
    for (screen, mut app) in account_screens() {
        for depth in [Depth::TrueColor, Depth::Ansi256, Depth::Ansi16, Depth::Off] {
            app.prefs.depth = depth;
            for bg in [Rgb(0, 0, 0), Rgb(255, 255, 255)] {
                app.prefs.background = Some(bg);
                for choice in theme::THEMES {
                    app.update(Msg::AccountTheme(Ok(Some(choice.id.into()))));
                    let t = app.prefs.theme;
                    assert_eq!(t.name.palette_id(), choice.id);
                    assert_eq!(t.depth, depth);
                    assert_eq!(t.dark, bg == Rgb(0, 0, 0));
                    for (w, h) in [(144, 45), (39, 42)] {
                        let term = common::draw_term(&mut app, w, h);
                        let buf = term.backend().buffer();
                        let named = choice.id != "system";
                        if named && t.fills() {
                            assert_eq!(Some(buf[(0, 0)].bg), t.ground().bg, "{screen}");
                            assert!(
                                buf.content().iter().any(|c| Some(c.bg) == t.base().bg),
                                "{screen}"
                            );
                        }
                        for (i, cell) in buf.content().iter().enumerate() {
                            // System inherits the terminal. At 16 colours sheets use outlines,
                            // and with colour off even program output must be monochrome.
                            let valid = |color| match depth {
                                Depth::Off => color == Color::Reset,
                                _ if !named => true,
                                Depth::Ansi16 => {
                                    !matches!(color, Color::Rgb(..) | Color::Indexed(16..))
                                }
                                Depth::Ansi256 => matches!(color, Color::Indexed(_)),
                                Depth::TrueColor => color != Color::Reset,
                            };
                            assert!(
                                valid(cell.bg) && valid(cell.fg),
                                "{screen} {w}x{h} {} {bg:?} {depth:?} at {:?}: {cell:?}",
                                choice.id,
                                buf.pos_of(i)
                            );
                        }
                    }
                }
            }
        }
    }
}

/// Colour comes from the theme (the design tokens): no other source file names one. The four listed don't choose any:
/// a program's own output (term.rs), a drawn colour written out as codes (link.rs), the terminals `view` checks a
/// theme against (view_cli.rs), and black for a saved colour that can't be read (settings.rs).
#[test]
fn only_the_theme_names_a_colour() {
    const NOT_CHOSEN: [&str; 4] = ["term.rs", "link.rs", "view_cli.rs", "settings.rs"];
    // Named colours, ratatui's shorthands (`"x".red()`), and values made by hand.
    let named = [
        "Color::",
        "Rgb(",
        "from_u32(",
        ".black()",
        ".red()",
        ".green()",
        ".yellow()",
        ".blue()",
        ".magenta()",
        ".cyan()",
        ".gray()",
        ".dark_gray()",
        ".white()",
        ".on_",
        ".light_",
    ];
    fn files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                files(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push(path);
            }
        }
    }
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut all = vec![];
    files(&src, &mut all);
    assert!(all.len() > 40, "{all:?}");
    let mut found = vec![];
    for path in all {
        let name = path
            .strip_prefix(&src)
            .unwrap()
            .to_string_lossy()
            .to_string();
        if name.starts_with("theme") || NOT_CHOSEN.contains(&name.as_str()) {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        let drawn = text.split("\n#[cfg(test)]\nmod ").next().unwrap();
        for (i, line) in drawn.lines().enumerate() {
            let code = line.split("//").next().unwrap();
            if named.iter().any(|n| code.contains(n)) {
                found.push(format!("{name}:{}: {}", i + 1, line.trim()));
            }
        }
    }
    assert!(
        found.is_empty(),
        "take the colour from theme.rs instead:\n{}",
        found.join("\n")
    );
}

/// The Direct Chat screen, a secret being typed and a step picked: every colour is a role, in light and dark, and
/// with colour off nothing is lost.
#[test]
fn a_direct_chat_draws_in_every_theme() {
    let id = "0123456789abcdef0123456789abcdef";
    let secret = serde_json::json!({ "id": "c".repeat(32), "name": "PAYMENTS_KEY", "label": "Payments API key",
        "chat": "Fix navbar spacing", "href": format!("/direct-chats/{id}"), "result": null,
        "local": "This computer", "localSaved": false, "github": null, "replace": false, "reuse": null,
        "replaceAt": null });
    let step = serde_json::json!({ "state": "on", "governed": true, "scopes": [], "line": "Turbo mode on",
        "note": null, "canPause": true, "canResume": false, "autoCount": 0, "pending": [{ "id": 1,
        "digest": "a".repeat(64), "title": "Run a command", "reason": "", "hidden": false,
        "detail": "{\"tool\":\"Bash\",\"input\":{\"command\":\"ls\"}}", "askedAt": "2026-12-26T10:00:00.000Z" }] });
    for (name, depth) in [
        (ThemeName::Dark, Depth::TrueColor),
        (ThemeName::Light, Depth::TrueColor),
        (ThemeName::Light, Depth::Ansi256),
        (ThemeName::Dark, Depth::Off),
    ] {
        for (part, k, words) in [
            ("secretCard", "\nab", "Save securely"),
            ("guardrails", "1", "› 1 Allow once"),
        ] {
            let mut chat = fake::fixture("direct-chat-detail.json");
            if part == "secretCard" {
                chat["turns"][0][part] = secret.clone();
            } else {
                chat[part] = step.clone();
            }
            let mut app = on("t-live");
            app.prefs.theme = Theme::build(name, depth, None, &[]).0;
            let fx = toolroll_tui::direct::open(&mut app, id.into());
            let Some(Effect::FetchDirectChat(ask)) = fx.first() else {
                panic!("{fx:?}")
            };
            app.update(Msg::DirectChat(ask.clone(), Ok(parse(chat))));
            for c in k.chars() {
                common::draw_checked(&mut app, 80, 24);
                keys(&mut app, &c.to_string());
            }
            for (w, h) in SIZES {
                let term = common::draw_checked(&mut app, w, h);
                let shown = term.backend().to_string();
                assert!(shown.contains(words) || h < 24, "{name:?} {w}x{h}\n{shown}");
            }
        }
    }
}
