//! `toolroll-tui view read | set | reset`: the workbench's look, read and changed without a screen, for the person's
//! own lead ("restyle my workbench") and the CLI's undo (`toolroll view theme set`, `toolroll view reset`).
//!
//! One safety story: every write goes through the Settings screen's own writer (settings.rs write_safely: every folder
//! up to the root trusted, the file opened and replaced relative to its folder, never through a link, 0600, comments and
//! unknown keys kept), and every result is read back with the same strict reader the screen uses. Data only: a theme
//! is a base and role colours; nothing here runs anything.
//!
//! Never through here: `[keys]`. A remapped key could make a consequential act (accept, cancel) a one-key accident, so
//! keys stay with the person (tui.toml, or the Settings screen).
use crate::settings::{self, Env, FileState, Settings};
use crate::theme::{Depth, Rgb, Role, Theme, ThemeName};
use serde_json::{json, Map, Value};

/// What `read` says about styling, for an agent that will change it.
pub const GUIDE: &str = "Change Toolroll's look (both the desktop app and terminal workbench) with toolroll_view_set: \
a built-in theme (see themes.built_in), a saved theme (save_theme: a name, a built-in base and role \
colours; use: true switches to it), or role colours (colors — including chat-bubble and chat-bubble-ink for user chat \
message bubbles). Every pair of colours the screen draws must keep its contrast, as a 256-colour terminal shows it too: \
text 4.5:1, marks 3:1 — a change that breaks one is refused with the reason (setting chat-bubble alone automatically \
picks contrasting text unless you also set chat-bubble-ink). Status colours, including the Needs you chip and \
all status fills, come from the themes only and can't be set here. At 16 colours (or with NO_COLOR) role colours \
aren't used and the base theme's terminal colours show, so pick a base that suits the person's terminal. Notifications, \
the key bar, costs and columns can be turned on or added, never off or removed: that is the person's to do. Keys can't \
be changed here: they stay with the person (tui.toml's [keys], or the Settings screen), so an accept or a cancel never \
becomes a one-key accident.";

/// The longest change accepted, and the most role colours in one.
const MAX_INPUT: usize = 16 * 1024;
const MAX_COLORS: usize = 16;

/// Run `view <verb>`: the JSON answer on standard output and the exit code (0 done, 1 refused, 2 misuse).
pub fn main(args: &[String], input: &str) -> (i32, String) {
    let env = Env::from_process();
    let answer = match args.first().map(String::as_str) {
        Some("read") => Ok(read(&env)),
        Some("set") => set(&env, input).map(|changed| json!({ "ok": true, "changed": changed })),
        Some("reset") => reset(&env).map(|said| json!({ "ok": true, "said": said })),
        _ => {
            return (
                2,
                json!({ "ok": false, "why": "view read | view set (a change on standard input) | view reset" })
                    .to_string(),
            )
        }
    };
    match answer {
        Ok(v) => (0, v.to_string()),
        Err(why) => (1, json!({ "ok": false, "why": why }).to_string()),
    }
}

fn file_words(state: &FileState) -> String {
    match state {
        FileState::Missing => "missing (the defaults)".into(),
        FileState::Read => "read".into(),
        FileState::Ignored(why) => format!("ignored: {why}"),
    }
}

/// The settings in use, what may be changed (and to what), the theme roles, the themes, and the guide.
pub fn read(env: &Env) -> Value {
    let (s, path, file, warnings) = settings::load(env);
    let colors: Map<String, Value> = s
        .colors
        .iter()
        .map(|(r, c)| (r.key().to_string(), json!(c.hex())))
        .collect();
    json!({
        "settings": settings_json(&s),
        "colors": colors,
        "file": { "state": file_words(&file), "exists": path.is_some_and(|p| p.exists()), "warnings": warnings },
        "allowed": {
            "theme": "an id from themes.built_in | a saved theme's name",
            "save_theme": { "name": format!("lowercase letters, digits and dashes, at most {}", settings::THEME_NAME_MAX), "base": "an id from themes.built_in", "colors": "role → #rrggbb", "use": "true to switch to it" },
            "colors": "role → #rrggbb (laid over the theme; never a status role)",
            "density": ["compact", "comfortable"],
            "glyphs": ["unicode", "ascii", "nerd"],
            "columns": { "of": settings::Column::ALL.iter().map(|c| c.key()).collect::<Vec<_>>(), "rule": "add only: every column shown now stays" },
            "list_side": ["left", "right"],
            "reduced_motion": "true | false",
            "key_bar": "true (turning it off is the person's)",
            "show_costs": "true (turning it off is the person's)",
            "notifications": { "asks": "true", "finished": "true", "failed": "true", "off": "the person's to do" },
            "keys": "never here: the person changes keys"
        },
        "roles": Role::ALL.iter().map(|r| json!({ "role": r.key(), "colours": r.words() })).collect::<Vec<_>>(),
        "themes": {
            "built_in": crate::theme::THEMES.iter().map(|t| t.id).chain(ThemeName::ALL.iter().map(|t| t.key())).collect::<Vec<_>>(),
            "saved": s.saved_themes.iter().map(|t| json!({
                "name": t.name, "base": t.base.key(),
                "colors": t.roles.iter().map(|(r, c)| (r.key().to_string(), json!(c.hex()))).collect::<Map<String, Value>>()
            })).collect::<Vec<_>>(),
        },
        "guide": GUIDE,
    })
}

fn settings_json(s: &Settings) -> Value {
    json!({
        "theme": s.theme_label.clone().unwrap_or_else(|| s.theme.key().to_string()),
        "density": match s.density { settings::Density::Compact => "compact", settings::Density::Comfortable => "comfortable" },
        "glyphs": s.glyphs.key(),
        "columns": s.columns.iter().map(|c| c.key()).collect::<Vec<_>>(),
        "list_side": s.list_side.key(),
        "reduced_motion": s.reduced_motion,
        "key_bar": s.key_bar,
        "show_costs": s.show_costs,
        "notifications": { "asks": s.notify.asks, "finished": s.notify.finished, "failed": s.notify.failed },
    })
}

/// A TOML string of a value already checked to hold only plain characters.
fn quoted(v: &str) -> String {
    format!("\"{v}\"")
}

/// One checked edit: where it goes (section, key), the TOML value, and its words.
struct Edit {
    section: String,
    key: String,
    value: String,
    words: String,
}

fn a_bool(v: &Value, what: &str) -> Result<bool, String> {
    v.as_bool()
        .ok_or_else(|| format!("{what} is true or false"))
}

fn a_choice<'a>(v: &'a Value, what: &str, allowed: &[&str]) -> Result<&'a str, String> {
    match v.as_str() {
        Some(s) if allowed.contains(&s) => Ok(s),
        _ => Err(format!("{what} is one of: {}", allowed.join(", "))),
    }
}

/// Role colours from a JSON object: known roles, `#rrggbb` only, and never a status's.
fn role_colors(v: &Value, what: &str) -> Result<Vec<(Role, Rgb)>, String> {
    let Some(map) = v.as_object() else {
        return Err(format!("{what} is a table of role → \"#rrggbb\""));
    };
    if map.len() > MAX_COLORS {
        return Err(format!("{what} holds at most {MAX_COLORS} roles"));
    }
    let mut out = vec![];
    for (role, c) in map {
        let Some(r) = Role::from_key(role) else {
            return Err(format!(
                "{} isn't a role (they are: {})",
                crate::text::fit(&crate::text::clean(role), 24),
                Role::ALL
                    .iter()
                    .map(|r| r.key())
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        };
        // A status's colour is its meaning: it comes from the themes, never from here.
        if STATUS_ROLES.contains(&r) {
            return Err(format!(
                "{} is a status colour: statuses keep their theme's colours (needs you, running, passed and failed, and their badges), so they always mean what they say",
                r.key()
            ));
        }
        let hex = c.as_str().unwrap_or("");
        let ok = hex.len() == 7
            && hex.starts_with('#')
            && hex[1..].chars().all(|c| c.is_ascii_hexdigit());
        let Some(rgb) = Rgb::parse(hex).filter(|_| ok) else {
            return Err(format!("{role} needs a colour like \"#1a2b3c\""));
        };
        out.push((r, rgb));
    }
    Ok(out)
}

/// The roles whose colour is a status's meaning (and its badge's wash): set by themes only.
pub const STATUS_ROLES: [Role; 10] = [
    Role::NeedsYou,
    Role::NeedsYouFill,
    Role::OnNeeds,
    Role::NeedsYouSoft,
    Role::Running,
    Role::Passed,
    Role::Failed,
    Role::RunningSoft,
    Role::PassedSoft,
    Role::FailedSoft,
];

/// Said when a change would turn off something that alerts or shows the person.
pub const OFF_IS_YOURS: &str = "Turning that off is yours to do: Settings, or tui.toml.";

/// Said when the agent asks for a saved theme that colours statuses its own way.
pub const THEME_STATUS: &str = "That theme changes status colours, so only you can switch to it.";

/// Said when tui.toml changed between the agent's change being checked and being written.
pub const CHANGED_MEANWHILE: &str = "Your settings changed meanwhile; ask again.";

/// The backgrounds a base theme is drawn on: the terminal and named themes on whatever the terminal's is (a dark and a light one).
fn backgrounds_of(base: ThemeName) -> &'static [Option<Rgb>] {
    if matches!(base, ThemeName::Terminal | ThemeName::Named(_)) {
        &[None, Some(Rgb(255, 255, 255)), Some(Rgb(0, 0, 0))]
    } else {
        &[None]
    }
}

/// Whether these role colours over this base give any status (or its badge) a colour the base itself doesn't.
fn changes_statuses(base: ThemeName, roles: &[(Role, Rgb)]) -> bool {
    roles
        .iter()
        .filter(|(r, _)| STATUS_ROLES.contains(r))
        .any(|(r, c)| {
            !backgrounds_of(base).iter().any(|b| {
                Theme::build(base, Depth::TrueColor, *b, &[])
                    .0
                    .palette
                    .get(*r)
                    == crate::theme::Paint::Rgb(*c)
            })
        })
}

/// The status colours a settings file draws (its theme, its colours laid over), as the screen builds them.
fn statuses_of(theme: ThemeName, colors: &[(Role, Rgb)]) -> Vec<crate::theme::Paint> {
    let (t, _) = Theme::build(theme, Depth::TrueColor, None, colors);
    STATUS_ROLES.iter().map(|r| t.palette.get(*r)).collect()
}

/// What an agent's change may never do, judged on the whole file before and after (the text about to be written): turn
/// off a notification, the key bar or costs; remove a column; change keys; give statuses colours other than the ones
/// they had, unless back to the theme's own; or break a contrast floor it didn't already break.
fn agent_may(before: &Settings, after: &Settings) -> Result<(), String> {
    let n = (&before.notify, &after.notify);
    let off = |b: bool, a: bool| b && !a;
    if off(n.0.asks, n.1.asks) || off(n.0.finished, n.1.finished) || off(n.0.failed, n.1.failed) {
        return Err(OFF_IS_YOURS.into());
    }
    if off(before.key_bar, after.key_bar) || off(before.show_costs, after.show_costs) {
        return Err(OFF_IS_YOURS.into());
    }
    if let Some(gone) = before.columns.iter().find(|c| !after.columns.contains(c)) {
        return Err(format!(
            "{} (the {} column).",
            OFF_IS_YOURS.trim_end_matches('.'),
            gone.key()
        ));
    }
    if before.keymap != after.keymap {
        return Err("Keys can't be changed here: they stay with the person.".into());
    }
    let now = statuses_of(after.theme, &after.colors);
    if now != statuses_of(before.theme, &before.colors) && now != statuses_of(after.theme, &[]) {
        return Err(THEME_STATUS.into());
    }
    if (after.theme, &after.colors) != (before.theme, &before.colors) {
        keeps_contrast(after.theme, &after.colors)?;
    }
    Ok(())
}

/// Whether these colours over this base keep every contrast floor; the reason when they don't.
fn keeps_contrast(base: ThemeName, colors: &[(Role, Rgb)]) -> Result<(), String> {
    // The terminal theme sits on whatever the terminal's background is: checked on a dark one and a light one.
    let refused: Vec<String> = backgrounds_of(base)
        .iter()
        .flat_map(|b| Theme::build(base, Depth::TrueColor, *b, colors).1)
        .collect();
    match refused.first() {
        None => Ok(()),
        Some(why) => Err(why
            .replace("Your colour for", "The colour for")
            .replace(" wasn't used: ", " can't be used: ")),
    }
}

/// The edits a change asks for, each checked; the whole change is refused at its first problem.
fn edits_of(change: &Map<String, Value>, now: &Settings) -> Result<Vec<Edit>, String> {
    let mut edits = vec![];
    let mut theme_after: (ThemeName, Vec<(Role, Rgb)>) = (now.theme, vec![]);
    if let Some(saved) = now
        .theme_label
        .as_ref()
        .and_then(|l| now.saved_themes.iter().find(|t| &t.name == l))
    {
        theme_after = (saved.base, saved.roles.clone());
    }
    let mut colors_after: Vec<(Role, Rgb)> = vec![];
    let mut saved_names: Vec<String> = now.saved_themes.iter().map(|t| t.name.clone()).collect();
    for (key, v) in change {
        match key.as_str() {
            "keys" => {
                return Err("Keys can't be changed here: they stay with you (tui.toml's [keys], or the Settings screen), so an accept or a cancel never becomes a one-key accident.".into())
            }
            "save_theme" => {
                let Some(t) = v.as_object() else {
                    return Err("save_theme is { name, base, colors, use }".into());
                };
                for k in t.keys() {
                    if !["name", "base", "colors", "use"].contains(&k.as_str()) {
                        return Err(format!("save_theme holds name, base, colors and use only, not {}", crate::text::fit(&crate::text::clean(k), 24)));
                    }
                }
                let name = t.get("name").and_then(Value::as_str).unwrap_or("");
                if !settings::theme_name_ok(name) {
                    return Err(format!(
                        "A theme's name is a lowercase letter, then letters, digits and dashes, at most {}, and not a built-in theme's",
                        settings::THEME_NAME_MAX
                    ));
                }
                let base = t.get("base").and_then(Value::as_str).and_then(ThemeName::from_key).ok_or("save_theme's base must be a built-in theme id")?;
                let roles = role_colors(t.get("colors").unwrap_or(&Value::Object(Map::new())), "save_theme's colors")?;
                keeps_contrast(base, &roles)?;
                let section = format!("themes.{name}");
                edits.push(Edit { section: section.clone(), key: "base".into(), value: quoted(base.key()), words: format!("theme {name}: base {}", base.key()) });
                for (r, c) in &roles {
                    edits.push(Edit { section: section.clone(), key: r.key().into(), value: quoted(&c.hex()), words: format!("theme {name}: {} {}", r.key(), c.hex()) });
                }
                saved_names.push(name.to_string());
                if t.get("use").and_then(Value::as_bool) == Some(true) {
                    edits.push(Edit { section: String::new(), key: "theme".into(), value: quoted(name), words: format!("theme: {} → {name}", now.theme_label.clone().unwrap_or_else(|| now.theme.key().into())) });
                    theme_after = (base, roles);
                }
            }
            "theme" => {
                let name = v.as_str().unwrap_or("");
                if let Some(t) = ThemeName::from_key(name) {
                    theme_after = (t, vec![]);
                } else if saved_names.iter().any(|n| n == name) {
                    if let Some(t) = now.saved_themes.iter().find(|t| t.name == name) {
                        // A saved theme (an older one, or the person's own) may colour statuses its own way: only the
                        // person may switch to that one.
                        if changes_statuses(t.base, &t.roles) {
                            return Err(THEME_STATUS.into());
                        }
                        theme_after = (t.base, t.roles.clone());
                    }
                } else {
                    return Err(format!(
                        "theme must be a built-in id or a saved theme ({})",
                        if saved_names.is_empty() { "none saved yet".to_string() } else { saved_names.join(", ") }
                    ));
                }
                edits.push(Edit { section: String::new(), key: "theme".into(), value: quoted(name), words: format!("theme: {} → {name}", now.theme_label.clone().unwrap_or_else(|| now.theme.key().into())) });
            }
            "colors" => {
                colors_after = role_colors(v, "colors")?;
                for (r, c) in &colors_after {
                    edits.push(Edit { section: "colors".into(), key: r.key().into(), value: quoted(&c.hex()), words: format!("{}: {}", r.key(), c.hex()) });
                }
            }
            "density" => {
                let d = a_choice(v, "density", &["compact", "comfortable"])?;
                edits.push(Edit { section: String::new(), key: "density".into(), value: quoted(d), words: format!("density → {d}") });
            }
            "glyphs" => {
                let g = a_choice(v, "glyphs", &["unicode", "ascii", "nerd"])?;
                edits.push(Edit { section: String::new(), key: "glyphs".into(), value: quoted(g), words: format!("glyphs → {g}") });
            }
            "list_side" => {
                let side = a_choice(v, "list_side", &["left", "right"])?;
                edits.push(Edit { section: String::new(), key: "list-side".into(), value: quoted(side), words: format!("list side → {side}") });
            }
            "columns" => {
                let Some(list) = v.as_array().filter(|l| l.len() <= settings::Column::ALL.len()) else {
                    return Err("columns is a list of agent, step, age, cost, project".into());
                };
                let mut keys = vec![];
                for c in list {
                    let k = a_choice(c, "a column", &["agent", "step", "age", "cost", "project"])?;
                    if !keys.contains(&k) {
                        keys.push(k);
                    }
                }
                // Columns may be added, never taken away: a column the person sees stays (yours to change).
                if let Some(gone) = now.columns.iter().find(|c| !keys.contains(&c.key())) {
                    return Err(format!("{} (the {} column).", OFF_IS_YOURS.trim_end_matches('.'), gone.key()));
                }
                let value = format!("[{}]", keys.iter().map(|k| quoted(k)).collect::<Vec<_>>().join(", "));
                edits.push(Edit { section: String::new(), key: "columns".into(), value: value.clone(), words: format!("columns → {value}") });
            }
            "reduced_motion" | "key_bar" | "show_costs" => {
                let b = a_bool(v, key)?;
                // The key bar and costs show the person something: on only, never off.
                if !b && key != "reduced_motion" {
                    return Err(OFF_IS_YOURS.into());
                }
                let toml_key = key.replace('_', "-");
                edits.push(Edit { section: String::new(), key: toml_key.clone(), value: b.to_string(), words: format!("{toml_key} → {b}") });
            }
            "notifications" => {
                let Some(n) = v.as_object() else {
                    return Err("notifications is { asks, finished, failed }".into());
                };
                for (k, b) in n {
                    if !["asks", "finished", "failed"].contains(&k.as_str()) {
                        return Err("notifications holds asks, finished and failed".into());
                    }
                    let b = a_bool(b, k)?;
                    // What alerts the person: on only, never off.
                    if !b {
                        return Err(OFF_IS_YOURS.into());
                    }
                    edits.push(Edit { section: "notifications".into(), key: k.clone(), value: b.to_string(), words: format!("notifications.{k} → {b}") });
                }
            }
            other => {
                return Err(format!(
                    "{} can't be changed here (theme, save_theme, colors, density, glyphs, columns, list_side, reduced_motion, key_bar, show_costs, notifications)",
                    crate::text::fit(&crate::text::clean(other), 24)
                ))
            }
        }
    }
    if edits.is_empty() {
        return Err("Nothing to change.".into());
    }
    // The look as it will be: its colours (the theme's, then [colors] as they will stand) keep every floor.
    let mut standing: Vec<(Role, Rgb)> = now
        .colors
        .iter()
        .filter(|(r, _)| !theme_after.1.iter().any(|(t, _)| t == r))
        .copied()
        .collect();
    if now.theme_label.is_some() {
        // The old saved theme's roles are no longer laid under [colors].
        if let Some(old) = now
            .theme_label
            .as_ref()
            .and_then(|l| now.saved_themes.iter().find(|t| &t.name == l))
        {
            standing.retain(|c| !old.roles.contains(c));
        }
    }
    standing.retain(|(r, _)| !colors_after.iter().any(|(c, _)| c == r));
    let mut all = theme_after.1.clone();
    all.extend(standing);
    all.extend(colors_after);
    keeps_contrast(theme_after.0, &all)?;
    Ok(edits)
}

/// Apply a change (JSON on standard input) to tui.toml through the safe writer; its words, one per edit.
pub fn set(env: &Env, input: &str) -> Result<Vec<String>, String> {
    let prepared = prepare(env, input)?;
    apply(env, prepared)
}

/// A change checked against one exact snapshot of tui.toml: the text it was checked against, and its edits.
pub struct Prepared {
    path: std::path::PathBuf,
    snapshot: String,
    edits: Vec<Edit>,
}

/// Read tui.toml once (the snapshot) and check a change against exactly that text.
pub fn prepare(env: &Env, input: &str) -> Result<Prepared, String> {
    if input.len() > MAX_INPUT {
        return Err("That change is too long.".into());
    }
    let change: Value =
        serde_json::from_str(input).map_err(|_| "A change is a JSON object.".to_string())?;
    let Some(change) = change.as_object() else {
        return Err("A change is a JSON object.".into());
    };
    let Some(path) = env.settings_path() else {
        return Err("There's no home folder to keep tui.toml in.".into());
    };
    let snapshot = match settings::read_safely(&path, env.home.as_deref()) {
        // No file: the writer starts from the fresh head, so that is the text checked against.
        Ok(None) => settings::FRESH_HEAD.to_string(),
        Ok(Some(text)) => text,
        Err(why) => {
            return Err(format!(
                "tui.toml isn't changed while it is ignored ({why})."
            ))
        }
    };
    let (now, _) = settings::parse(&snapshot);
    let edits = edits_of(change, &now)?;
    Ok(Prepared {
        path,
        snapshot,
        edits,
    })
}

/// Write a prepared change. Under the writer's lock (settings.rs lock_dir), the file is read again and must be exactly
/// the snapshot the change was checked against (byte for byte), else nothing is written; the text about to be
/// written is read back with the screen's own reader and judged whole (agent_may) before it replaces the file.
pub fn apply(env: &Env, prepared: Prepared) -> Result<Vec<String>, String> {
    let Prepared {
        path,
        snapshot,
        edits,
    } = prepared;
    let refused = std::cell::RefCell::new(None::<String>);
    let write = |text: &str| -> String {
        if text != snapshot {
            *refused.borrow_mut() = Some(CHANGED_MEANWHILE.into());
            return text.to_string();
        }
        let mut out = text.to_string();
        for e in &edits {
            out = settings::set_in_toml(&out, &e.section, &e.key, &e.value);
        }
        let (was, before) = settings::parse(text);
        let (will, after) = settings::parse(&out);
        if after.len() > before.len() {
            let why = after
                .into_iter()
                .find(|w| !before.contains(w))
                .unwrap_or_default();
            *refused.borrow_mut() = Some(format!("That change wasn't written: {why}"));
            return text.to_string();
        }
        if let Err(why) = agent_may(&was, &will) {
            *refused.borrow_mut() = Some(why);
            return text.to_string();
        }
        out
    };
    settings::write_safely(&path, env.home.as_deref(), &write)
        .map_err(|why| format!("tui.toml wasn't written ({why})."))?;
    if let Some(why) = refused.into_inner() {
        return Err(why);
    }
    Ok(edits.into_iter().map(|e| e.words).collect())
}

/// Restore the look, retaining the person's exact keys table and a unique backup of the locked original.
pub fn reset(env: &Env) -> Result<String, String> {
    let Some(path) = env.settings_path() else {
        return Err("There's no home folder to keep tui.toml in.".into());
    };
    match settings::read_safely(&path, env.home.as_deref()) {
        Ok(None) => return Ok("Already the defaults: there's no tui.toml.".into()),
        Ok(Some(_)) => (),
        Err(why) => {
            return Err(format!(
                "tui.toml can't be read safely ({why}), so nothing was reset."
            ))
        }
    }
    let backup = settings::write_with_backup(
        &path,
        env.home.as_deref(),
        settings::FRESH_HEAD,
        settings::MAX_BYTES,
        false,
        true,
        &reset_text,
    )?;
    Ok(match backup {
        Some(name) => format!("Your workbench look is back to the defaults; your keys are unchanged. The previous file is {name}."),
        // Nothing changed, so nothing was kept beside it.
        None => "Already the defaults; nothing was changed or backed up.".into(),
    })
}

fn reset_text(text: &str) -> String {
    let mut out = settings::FRESH_HEAD.to_string();
    let mut keys = false;
    let mut comments = String::new();
    for raw in text
        .strip_prefix(settings::FRESH_HEAD)
        .unwrap_or(text)
        .split_inclusive('\n')
    {
        let line = settings::without_comment(raw).trim();
        if line.starts_with('[') && line.ends_with(']') {
            keys = line[1..line.len() - 1].trim() == "keys";
            if keys {
                out.push_str(&comments);
            }
            comments.clear();
        } else if !keys && line.is_empty() {
            comments.push_str(raw);
            continue;
        } else if !keys {
            comments.clear();
        }
        if keys {
            out.push_str(raw);
        }
    }
    out
}
