//! Session & layout persistence for the TUI workspace:
//!
//! Saves and restores the user's workspace layout (docked Lead Chat state, active view/filter,
//! active tab, split orientation/ratio, list side & width) to a private owner-only JSON file
//! (`~/.config/toolroll/tui-layout.json` by default, or the path specified by
//! `TOOLROLL_TUI_LAYOUT_PATH` for deterministic isolated tests that never touch `$HOME`).
use crate::app::{Filter, Tab};
use crate::panes::Layout;
use crate::viewstate::{ListState, Side};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Environment variable overriding the layout persistence path (keeps unit tests isolated from `$HOME`).
pub const ENV_LAYOUT_PATH: &str = "TOOLROLL_TUI_LAYOUT_PATH";

/// Maximum accepted layout file size (16 KiB).
pub const MAX_BYTES: u64 = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutSnapshot {
    pub version: u32,
    pub chat_open: bool,
    pub chat_docked: bool,
    pub filter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter_project: Option<String>,
    pub active_tab: String,
    pub layout: String,
    pub list_side: String,
    pub list_state: String,
    pub list_width: u16,
    pub ratio_x: u16,
    pub ratio_y: u16,
}

impl Default for LayoutSnapshot {
    fn default() -> Self {
        Self {
            version: 1,
            chat_open: false,
            chat_docked: false,
            filter: "all".into(),
            filter_project: None,
            active_tab: "live".into(),
            layout: Layout::Focused.key().into(),
            list_side: Side::Left.key().into(),
            list_state: ListState::Full.key().into(),
            list_width: 46,
            ratio_x: 50,
            ratio_y: 50,
        }
    }
}

impl LayoutSnapshot {
    pub fn tab_key(tab: Tab) -> &'static str {
        match tab {
            Tab::Live => "live",
            Tab::Steps => "steps",
            Tab::Diff => "diff",
            Tab::Terminal => "terminal",
        }
    }

    pub fn parse_tab(key: &str) -> Tab {
        match key {
            "steps" => Tab::Steps,
            "diff" => Tab::Diff,
            "terminal" => Tab::Terminal,
            _ => Tab::Live,
        }
    }

    pub fn filter_parts(filter: &Filter) -> (String, Option<String>) {
        match filter {
            Filter::Project(name) => ("project".into(), Some(name.clone())),
            other => (other.key().into(), None),
        }
    }

    pub fn parse_filter(&self) -> Filter {
        if self.filter == "project" {
            if let Some(p) = self
                .filter_project
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty() && p.len() <= 128)
            {
                return Filter::Project(p.to_string());
            }
            return Filter::All;
        }
        Filter::from_key(&self.filter).unwrap_or(Filter::All)
    }

    pub fn parse_layout(&self) -> Layout {
        Layout::from_key(&self.layout).unwrap_or(Layout::Focused)
    }

    pub fn parse_side(&self) -> Side {
        Side::from_key(&self.list_side).unwrap_or(Side::Left)
    }

    pub fn parse_list_state(&self) -> ListState {
        ListState::from_key(&self.list_state).unwrap_or(ListState::Full)
    }

    pub fn clamped(mut self) -> Self {
        self.version = 1;
        self.list_width = self.list_width.clamp(20, 200);
        self.ratio_x = self.ratio_x.clamp(20, 80);
        self.ratio_y = self.ratio_y.clamp(20, 80);
        self
    }

    pub fn to_json_string(&self) -> String {
        let mut s = serde_json::to_string_pretty(&self.clone().clamped()).unwrap_or_default();
        s.push('\n');
        s
    }

    pub fn parse_json(text: &str) -> Option<Self> {
        let parsed: Self = serde_json::from_str(text).ok()?;
        if parsed.version != 1 {
            return None;
        }
        Some(parsed.clamped())
    }
}

/// Resolve the layout persistence file path from the current process environment.
/// Prefers `TOOLROLL_TUI_LAYOUT_PATH`, else `$XDG_CONFIG_HOME/toolroll/tui-layout.json`,
/// else `~/.config/toolroll/tui-layout.json`.
pub fn resolve_path() -> Option<PathBuf> {
    let override_path = std::env::var_os(ENV_LAYOUT_PATH)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    resolve_path_with(
        override_path.as_deref(),
        xdg_config.as_deref(),
        home.as_deref(),
    )
}

pub fn resolve_path_with(
    override_path: Option<&Path>,
    xdg_config_home: Option<&Path>,
    home: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(p) = override_path.filter(|p| !p.as_os_str().is_empty()) {
        return Some(p.to_path_buf());
    }
    if let Some(xdg) = xdg_config_home.filter(|p| p.is_absolute()) {
        return Some(xdg.join("toolroll").join("tui-layout.json"));
    }
    home.filter(|p| p.is_absolute())
        .map(|h| h.join(".config").join("toolroll").join("tui-layout.json"))
}

/// Load a saved `LayoutSnapshot` strictly (owner-only plain file, bounded size, valid v1 JSON).
#[cfg(unix)]
pub fn load(path: &Path) -> Option<LayoutSnapshot> {
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    // SAFETY: geteuid has no preconditions.
    let me = unsafe { libc::geteuid() };
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)
        .ok()?;
    let m = file.metadata().ok()?;
    if !m.file_type().is_file() || m.uid() != me || (m.mode() & 0o077) != 0 || m.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_BYTES {
        return None;
    }
    let text = std::str::from_utf8(&bytes).ok()?;
    LayoutSnapshot::parse_json(text)
}

#[cfg(not(unix))]
pub fn load(path: &Path) -> Option<LayoutSnapshot> {
    let text = std::fs::read_to_string(path).ok()?;
    if text.len() as u64 > MAX_BYTES {
        return None;
    }
    LayoutSnapshot::parse_json(&text)
}

/// Atomically save a `LayoutSnapshot` as an owner-only file (`0600` in a `0700` directory).
#[cfg(unix)]
pub fn save(path: &Path, snapshot: &LayoutSnapshot) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("layout path has no parent directory"))?;
    if std::fs::symlink_metadata(dir).is_err() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    let tmp = dir.join(format!(
        ".tui-layout.{}.{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&tmp)?;
    let wrote = file
        .write_all(snapshot.to_json_string().as_bytes())
        .and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = wrote.and_then(|_| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

#[cfg(not(unix))]
pub fn save(path: &Path, snapshot: &LayoutSnapshot) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    std::fs::write(path, snapshot.to_json_string())
}
