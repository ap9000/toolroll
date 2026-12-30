//! Native hardened Git checks (Slice 1 — replaces JS `pinnedWalk`, `nestedRepository`,
//! `includeIn`, and `lfsExtensionIn` in `src/teardown-git.ts`).
//!
//! Exposed BOTH as async RPC endpoints on `toolroll-engine serve` (executed on Tokio's
//! blocking pool so neither the engine runtime nor Node's event loop ever stalls) AND via
//! the `toolroll-engine git-check <pinned|nested|config-include|lfs-config>` subcommand
//! for synchronous callers (`viewedGitSync`/`checkoutGitSync`/`checkoutIncludes`) and
//! daemon-less CLI commands.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_CONFIG_BYTES: u64 = 1024 * 1024;
const PINNED_ENTRY_BUDGET: i64 = 400_000;

const COMMON_NAMES: &[&str] = &[
    "branches",
    "gc.pid",
    "logs",
    "lost-found",
    "modules",
    "objects",
    "packed-refs",
    "reftable",
    "refs",
    "remotes",
    "rr-cache",
    "shallow",
    "svn",
    "worktrees",
];

const WORKTREE_STATE: &[&str] = &[
    "HEAD",
    "ORIG_HEAD",
    "MERGE_HEAD",
    "MERGE_MSG",
    "MERGE_MODE",
    "MERGE_LABELS",
    "MERGE_AUTOSTASH",
    "MERGE_RR",
    "AUTO_MERGE",
    "FETCH_HEAD",
    "COMMIT_EDITMSG",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "SQUASH_MSG",
    "TAG_EDITMSG",
    "BISECT_LOG",
    "BISECT_START",
    "BISECT_TERMS",
    "BISECT_EXPECTED_REV",
    "BISECT_ANCESTORS_OK",
    "BISECT_NAMES",
    "BISECT_RUN",
    "BISECT_HEAD",
    "BISECT_FIRST_PARENT",
];

const WORKTREE_STATE_DIRS: &[&str] = &["sequencer", "rebase-merge", "rebase-apply"];

const NOT_A_MODULE_PATH: &[&str] = &[
    "refs",
    "logs",
    "reftable",
    "objects",
    "info",
    "worktrees",
    "hooks",
];

#[derive(Debug, Deserialize)]
struct LfsAllowlist {
    plain: Vec<String>,
    subsection: Vec<String>,
}

/// Shared single source of truth with TS `src/teardown-git.ts` (`src/lfs-allowlist.json`).
fn lfs_allowlist() -> &'static LfsAllowlist {
    static ALLOWLIST: OnceLock<LfsAllowlist> = OnceLock::new();
    ALLOWLIST.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../src/lfs-allowlist.json"))
            .expect("embedded src/lfs-allowlist.json must be valid JSON")
    })
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SwappedEntry {
    pub path: String,
    pub leads_to: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PinnedResult {
    pub ok: bool,
    pub swapped: Vec<SwappedEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WalkMode {
    Deep,
    Shallow,
    Store,
    DeepUnlinked,
}

fn object_stores(common: &Path) -> HashSet<PathBuf> {
    let mut stores = HashSet::new();
    stores.insert(common.join("objects"));

    fn visit(dir: &Path, depth: usize, stores: &mut HashSet<PathBuf>) {
        if depth > 8 {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if NOT_A_MODULE_PATH.contains(&name_str.as_ref()) {
                continue;
            }
            let at = entry.path();
            let own = |child: &str, expect_dir: bool| -> bool {
                fs::symlink_metadata(at.join(child))
                    .map(|m| {
                        !m.file_type().is_symlink()
                            && if expect_dir { m.is_dir() } else { m.is_file() }
                    })
                    .unwrap_or(false)
            };
            if own("config", false)
                && own("HEAD", false)
                && own("refs", true)
                && own("objects", true)
            {
                stores.insert(at.join("objects"));
                visit(&at.join("modules"), depth + 1, stores);
            } else {
                visit(&at, depth + 1, stores);
            }
        }
    }

    visit(&common.join("modules"), 0, &mut stores);
    stores
}

fn sibling_indexes(common: &Path, gitdir: &Path, linked: bool) -> HashSet<PathBuf> {
    let mut indexes = HashSet::new();
    if linked {
        indexes.insert(common.join("index"));
    }
    if let Ok(entries) = fs::read_dir(common.join("worktrees")) {
        for entry in entries.flatten() {
            let folder = entry.path();
            if folder != gitdir {
                indexes.insert(folder.join("index"));
            }
        }
    }
    indexes
}

/// Exact parity with `src/teardown-git.ts` `pinnedWalk(dirs)`.
pub fn pinned_walk(common: &Path, gitdir: &Path, linked: bool) -> PinnedResult {
    let mut swapped: Vec<SwappedEntry> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut budget: i64 = PINNED_ENTRY_BUDGET;
    let stores = object_stores(common);
    let siblings = sibling_indexes(common, gitdir, linked);

    #[allow(clippy::too_many_arguments)]
    fn check(
        path: PathBuf,
        mode: WalkMode,
        seen: &mut HashSet<PathBuf>,
        budget: &mut i64,
        stores: &HashSet<PathBuf>,
        siblings: &HashSet<PathBuf>,
        swapped: &mut Vec<SwappedEntry>,
    ) {
        if !seen.insert(path.clone()) {
            return;
        }
        let prev_budget = *budget;
        *budget -= 1;
        if prev_budget <= 0 {
            return;
        }
        let Ok(held) = fs::symlink_metadata(&path) else {
            return;
        };
        if held.file_type().is_symlink() {
            let leads_to = fs::canonicalize(&path)
                .ok()
                .map(|p| p.to_string_lossy().into_owned());
            swapped.push(SwappedEntry {
                path: path.to_string_lossy().into_owned(),
                leads_to,
            });
            return;
        }
        if held.is_file() && mode == WalkMode::Deep && held.nlink() > 1 && !siblings.contains(&path)
        {
            swapped.push(SwappedEntry {
                path: path.to_string_lossy().into_owned(),
                leads_to: None,
            });
            return;
        }
        if !held.is_dir() {
            return;
        }
        let entries = match fs::read_dir(&path) {
            Ok(rd) => rd,
            Err(_) => {
                // Fail closed: an unlistable directory hides what is inside.
                swapped.push(SwappedEntry {
                    path: path.to_string_lossy().into_owned(),
                    leads_to: None,
                });
                return;
            }
        };
        for entry_res in entries {
            let Ok(entry) = entry_res else {
                swapped.push(SwappedEntry {
                    path: path.to_string_lossy().into_owned(),
                    leads_to: None,
                });
                return;
            };
            let child = entry.path();
            if mode == WalkMode::Shallow {
                let is_link = fs::symlink_metadata(&child)
                    .map(|m| m.file_type().is_symlink())
                    .unwrap_or(false);
                if is_link {
                    check(
                        child,
                        WalkMode::Shallow,
                        seen,
                        budget,
                        stores,
                        siblings,
                        swapped,
                    );
                }
                continue;
            }
            if mode == WalkMode::Store {
                let name = entry.file_name();
                let next_mode = if name == "info" || name == "pack" {
                    WalkMode::DeepUnlinked
                } else {
                    WalkMode::Shallow
                };
                check(child, next_mode, seen, budget, stores, siblings, swapped);
                continue;
            }
            let next_mode = if stores.contains(&child) {
                WalkMode::Store
            } else {
                mode
            };
            check(child, next_mode, seen, budget, stores, siblings, swapped);
        }
    }

    for &name in COMMON_NAMES {
        if name != "objects" {
            check(
                common.join(name),
                WalkMode::Deep,
                &mut seen,
                &mut budget,
                &stores,
                &siblings,
                &mut swapped,
            );
        }
    }
    for &name in &["HEAD", "index"] {
        check(
            common.join(name),
            WalkMode::Deep,
            &mut seen,
            &mut budget,
            &stores,
            &siblings,
            &mut swapped,
        );
    }
    for &name in WORKTREE_STATE
        .iter()
        .chain(WORKTREE_STATE_DIRS.iter())
        .chain(["index", "refs", "logs", "reftable"].iter())
    {
        check(
            gitdir.join(name),
            WalkMode::Deep,
            &mut seen,
            &mut budget,
            &stores,
            &siblings,
            &mut swapped,
        );
    }
    match fs::read_dir(gitdir) {
        Ok(rd) => {
            for entry in rd.flatten() {
                if entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("sharedindex.")
                {
                    check(
                        entry.path(),
                        WalkMode::Deep,
                        &mut seen,
                        &mut budget,
                        &stores,
                        &siblings,
                        &mut swapped,
                    );
                }
            }
        }
        Err(_) => {
            swapped.push(SwappedEntry {
                path: gitdir.to_string_lossy().into_owned(),
                leads_to: None,
            });
        }
    }
    for store in &stores {
        check(
            store.clone(),
            WalkMode::Store,
            &mut seen,
            &mut budget,
            &stores,
            &siblings,
            &mut swapped,
        );
    }
    if budget <= 0 {
        swapped.push(SwappedEntry {
            path: common.to_string_lossy().into_owned(),
            leads_to: None,
        });
    }
    for p in [common, gitdir] {
        match fs::canonicalize(p) {
            Ok(real) if real != p => {
                swapped.push(SwappedEntry {
                    path: p.to_string_lossy().into_owned(),
                    leads_to: Some(real.to_string_lossy().into_owned()),
                });
            }
            Ok(_) => {}
            Err(_) => {
                swapped.push(SwappedEntry {
                    path: p.to_string_lossy().into_owned(),
                    leads_to: None,
                });
            }
        }
    }

    PinnedResult {
        ok: swapped.is_empty(),
        swapped,
    }
}

/// Exact parity with `src/teardown-git.ts` `nestedRepository(path)`.
/// Detects nested `.git` entries and bare repositories (`HEAD` + `objects` + `config`)
/// without following symlinks.
pub fn has_nested_repo(root: &Path) -> Result<bool, String> {
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = fs::read_dir(&dir).map_err(|e| format!("read_dir {}: {e}", dir.display()))?;
        let mut has_dot_git = false;
        let mut has_head = false;
        let mut has_objects = false;
        let mut has_config = false;
        let mut subdirs = Vec::new();

        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("dir entry {}: {e}", dir.display()))?;
            let name = entry.file_name();
            if name == ".git" {
                has_dot_git = true;
            } else if name == "HEAD" {
                has_head = true;
            } else if name == "objects" {
                has_objects = true;
            } else if name == "config" {
                has_config = true;
            }
            // DirEntry::file_type() does not follow symlinks on Unix.
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() && name != ".git" {
                    subdirs.push(entry.path());
                }
            }
        }

        if dir != root && (has_dot_git || (has_head && has_objects && has_config)) {
            return Ok(true);
        }
        pending.extend(subdirs);
    }
    Ok(false)
}

/// Open a regular file safely without following symlinks or blocking on FIFOs, bounded to 1 MiB.
/// Reads raw bytes (not UTF-8) because Git's own `config.c` parses raw byte streams and accepts
/// legacy-encoded values, comments, and quoted subsections (e.g. ISO-8859-1 / Latin-1).
fn read_regular_file_bytes(path: &Path) -> Result<Vec<u8>, &'static str> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file: File = opts
        .open(path)
        .map_err(|_| "a symlink or unreadable file")?;
    let meta = file.metadata().map_err(|_| "an unreadable file")?;
    if !meta.is_file() {
        return Err("a non-regular file");
    }
    if meta.len() > MAX_CONFIG_BYTES {
        return Err("a config file larger than 1 MiB");
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_CONFIG_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|_| "an unreadable file")?;
    if buf.len() as u64 > MAX_CONFIG_BYTES {
        return Err("a config file larger than 1 MiB");
    }
    Ok(buf)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedKey {
    section: String,
    subsection: Option<Vec<u8>>,
    variable: String,
    full_lower: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedConfig {
    keys: Vec<ParsedKey>,
    has_include_section: bool,
}

fn format_full_lower(section: &str, subsection: Option<&[u8]>, variable: &str) -> String {
    match subsection {
        Some(sub_bytes) => {
            let lowered: Vec<u8> = sub_bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
            let lossy = String::from_utf8_lossy(&lowered);
            format!("{section}.{lossy}.{variable}")
        }
        None => format!("{section}.{variable}"),
    }
}

/// Strict pure-Rust byte-level Git config parser matching `git config --no-includes --list`
/// for section headers, quoted/deprecated subsections (including non-UTF-8 legacy encodings),
/// line continuations, quoted values, and comments. Fails closed with a clear diagnostic
/// message on NUL bytes or any invalid syntax.
fn parse_git_config_keys(bytes: &[u8]) -> Result<ParsedConfig, &'static str> {
    if bytes.contains(&0) {
        return Err("a config file containing NUL bytes");
    }
    let mut pos = 0usize;
    let len = bytes.len();
    // Skip UTF-8 BOM if present (matches Git's config.c).
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        pos = 3;
    }

    let mut cur_section: Option<(String, Option<Vec<u8>>)> = None;
    let mut has_include_section = false;
    let mut keys = Vec::new();

    while pos < len {
        // Skip horizontal whitespace and blank lines.
        while pos < len && matches!(bytes[pos], b' ' | b'\t' | b'\r' | b'\n') {
            pos += 1;
        }
        if pos >= len {
            break;
        }
        let b = bytes[pos];
        if b == b'#' || b == b';' {
            while pos < len && bytes[pos] != b'\n' {
                pos += 1;
            }
            continue;
        }
        if b == b'[' {
            pos += 1;
            let sec_start = pos;
            while pos < len
                && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'-' || bytes[pos] == b'.')
            {
                pos += 1;
            }
            if pos == sec_start {
                return Err("an invalid section header in git config");
            }
            let raw_sec = std::str::from_utf8(&bytes[sec_start..pos])
                .map_err(|_| "an invalid section header in git config")?;
            let (section, mut subsection) = if let Some(dot) = raw_sec.find('.') {
                let s = raw_sec[..dot].to_ascii_lowercase();
                let sub = raw_sec[dot + 1..].to_ascii_lowercase().into_bytes();
                if s.is_empty() {
                    return Err("an invalid section header in git config");
                }
                (s, Some(sub))
            } else {
                (raw_sec.to_ascii_lowercase(), None)
            };
            // Optional whitespace + quoted subsection before ']'.
            let had_ws = pos < len && matches!(bytes[pos], b' ' | b'\t');
            while pos < len && matches!(bytes[pos], b' ' | b'\t') {
                pos += 1;
            }
            if pos < len && bytes[pos] == b'"' {
                if !had_ws || subsection.is_some() {
                    return Err("an invalid subsection header in git config");
                }
                pos += 1;
                let mut sub: Vec<u8> = Vec::new();
                let mut closed = false;
                while pos < len {
                    let ch = bytes[pos];
                    if ch == b'\n' {
                        return Err("an unterminated quoted subsection in git config");
                    }
                    if ch == b'"' {
                        pos += 1;
                        closed = true;
                        break;
                    }
                    if ch == b'\\' {
                        pos += 1;
                        if pos >= len || bytes[pos] == b'\n' {
                            return Err("an invalid escape in git config subsection");
                        }
                        sub.push(bytes[pos]);
                        pos += 1;
                    } else {
                        sub.push(ch);
                        pos += 1;
                    }
                }
                if !closed {
                    return Err("an unterminated quoted subsection in git config");
                }
                subsection = Some(sub);
            }
            if pos >= len || bytes[pos] != b']' {
                return Err("an invalid section header in git config");
            }
            pos += 1;
            if section == "include" || section == "includeif" {
                has_include_section = true;
            }
            cur_section = Some((section, subsection));
            continue;
        }

        // Variable assignment: requires active section.
        let Some((ref sec, ref sub)) = cur_section else {
            return Err("a config entry outside any section");
        };
        if !bytes[pos].is_ascii_alphabetic() {
            return Err("an invalid variable name in git config");
        }
        let var_start = pos;
        while pos < len && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'-') {
            pos += 1;
        }
        let variable = std::str::from_utf8(&bytes[var_start..pos])
            .map_err(|_| "an invalid variable name in git config")?
            .to_ascii_lowercase();
        while pos < len && matches!(bytes[pos], b' ' | b'\t') {
            pos += 1;
        }
        if pos < len && bytes[pos] == b'=' {
            pos += 1;
            // Parse value with quote and line-continuation handling until unquoted newline/comment.
            // Accepts arbitrary non-NUL bytes (including legacy non-UTF-8 encodings) just as Git does.
            let mut in_quote = false;
            while pos < len {
                let c = bytes[pos];
                if !in_quote && (c == b'\n' || c == b'#' || c == b';') {
                    if c == b'#' || c == b';' {
                        while pos < len && bytes[pos] != b'\n' {
                            pos += 1;
                        }
                    }
                    break;
                }
                if c == b'\\' {
                    pos += 1;
                    if pos >= len {
                        return Err("a trailing backslash in git config");
                    }
                    if bytes[pos] == b'\r' && pos + 1 < len && bytes[pos + 1] == b'\n' {
                        pos += 2;
                        continue;
                    }
                    if bytes[pos] == b'\n' {
                        pos += 1;
                        continue;
                    }
                    // Valid git config escapes inside/outside quotes: \\, \", \n, \t, \b
                    if !matches!(bytes[pos], b'\\' | b'"' | b'n' | b't' | b'b') {
                        return Err("an invalid escape sequence in git config");
                    }
                    pos += 1;
                    continue;
                }
                if c == b'"' {
                    in_quote = !in_quote;
                    pos += 1;
                    continue;
                }
                if in_quote && c == b'\n' {
                    return Err("an unterminated quoted value in git config");
                }
                pos += 1;
            }
            if in_quote {
                return Err("an unterminated quoted value in git config");
            }
            if pos < len && bytes[pos] == b'\n' {
                pos += 1;
            }
        } else if pos < len
            && (bytes[pos] == b'\n'
                || bytes[pos] == b'\r'
                || bytes[pos] == b'#'
                || bytes[pos] == b';')
        {
            while pos < len && bytes[pos] != b'\n' {
                pos += 1;
            }
            if pos < len {
                pos += 1;
            }
        } else if pos < len {
            return Err("invalid syntax after variable name in git config");
        }

        let full_lower = format_full_lower(sec, sub.as_deref(), &variable);
        keys.push(ParsedKey {
            section: sec.clone(),
            subsection: sub.clone(),
            variable,
            full_lower,
        });
    }

    Ok(ParsedConfig {
        keys,
        has_include_section,
    })
}

/// Exact parity with `src/teardown-git.ts` `includeIn(path)`:
/// returns `None` when the file is a valid plain git config with no includes, or `Some(reason)`
/// (either lowercased `include.path`/`includeif.*.path`, `"include"`, or a specific parse/read refusal).
pub fn check_config_include(path: &Path) -> Option<String> {
    let bytes = match read_regular_file_bytes(path) {
        Ok(b) => b,
        Err(reason) => return Some(reason.to_string()),
    };
    let parsed = match parse_git_config_keys(&bytes) {
        Ok(p) => p,
        Err(reason) => return Some(reason.to_string()),
    };
    for key in &parsed.keys {
        if (key.section == "include" && key.subsection.is_none() && key.variable == "path")
            || (key.section == "includeif" && key.variable == "path")
        {
            return Some(key.full_lower.clone());
        }
    }
    if parsed.has_include_section {
        return Some("include".to_string());
    }
    None
}

/// Exact parity with `src/teardown-git.ts` `lfsExtensionIn(checkout)`:
/// returns `true` when `.lfsconfig` is non-regular/unparseable or sets any command-capable
/// `lfs.*` or `include`/`includeif` key.
pub fn check_lfs_config(checkout: &Path) -> bool {
    let path = checkout.join(".lfsconfig");
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return true;
    }
    let Ok(bytes) = read_regular_file_bytes(&path) else {
        return true;
    };
    let Ok(parsed) = parse_git_config_keys(&bytes) else {
        return true;
    };
    if parsed.has_include_section {
        return true;
    }
    let allowlist = lfs_allowlist();
    for key in &parsed.keys {
        if key.section == "include" || key.section == "includeif" {
            return true;
        }
        if key.section == "lfs" {
            let inert = match key.subsection {
                None => allowlist.plain.iter().any(|k| k == &key.variable),
                Some(_) => allowlist.subsection.iter().any(|k| k == &key.variable),
            };
            if !inert {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn tmp_dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("tr-gitguard-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).expect("mkdir");
        fs::canonicalize(&d).expect("canon")
    }

    #[test]
    fn config_include_detects_includes_and_rejects_malformed_and_symlinks() {
        let d = tmp_dir("cfg");
        let ok = d.join("ok.cfg");
        fs::write(&ok, "[core]\n\trepositoryformatversion = 0\n\tbare = false\n[branch \"main\"]\n\tremote = origin\n").unwrap();
        assert_eq!(check_config_include(&ok), None);

        let inc = d.join("inc.cfg");
        fs::write(&inc, "[include]\n\tpath = /tmp/evil\n").unwrap();
        assert_eq!(check_config_include(&inc).as_deref(), Some("include.path"));

        let inc_if = d.join("incif.cfg");
        fs::write(
            &inc_if,
            "[includeIf \"gitdir:/tmp/\"]\n\tpath = /tmp/evil\n",
        )
        .unwrap();
        assert_eq!(
            check_config_include(&inc_if).as_deref(),
            Some("includeif.gitdir:/tmp/.path")
        );

        let empty_inc = d.join("emptyinc.cfg");
        fs::write(&empty_inc, "[include]\n").unwrap();
        assert_eq!(check_config_include(&empty_inc).as_deref(), Some("include"));

        let bad = d.join("bad.cfg");
        fs::write(&bad, "[broken\n\ta = 1\n").unwrap();
        assert_eq!(
            check_config_include(&bad).as_deref(),
            Some("an invalid section header in git config")
        );

        let nul = d.join("nul.cfg");
        fs::write(&nul, b"[user]\n\tname = a\x00b\n").unwrap();
        assert_eq!(
            check_config_include(&nul).as_deref(),
            Some("a config file containing NUL bytes")
        );

        let link = d.join("link.cfg");
        symlink(&ok, &link).unwrap();
        assert_eq!(
            check_config_include(&link).as_deref(),
            Some("a symlink or unreadable file")
        );

        // Legacy ISO-8859-1 / Latin-1 bytes in values, comments, and quoted subsections (matching git).
        let latin1 = d.join("latin1.cfg");
        fs::write(
            &latin1,
            b"[user]\n\tname = Jos\xe9\n# caf\xe9 comment\n[branch \"caf\xe9\"]\n\tremote = origin\n[branch \"caf\\\xe9\"]\n\tmerge = refs/heads/main\n",
        )
        .unwrap();
        assert_eq!(check_config_include(&latin1), None);

        // Multiline quoted value containing `[include]` is a value, not an include section.
        let multi = d.join("multi.cfg");
        fs::write(
            &multi,
            "[core]\n\tcomment = \"hello \\\n[include] world\"\n",
        )
        .unwrap();
        assert_eq!(check_config_include(&multi), None);

        // Legacy-encoded includeIf subsection is still caught and refused.
        let latin1_inc = d.join("latin1-inc.cfg");
        fs::write(
            &latin1_inc,
            b"[includeIf \"gitdir:/tmp/caf\xe9/\"]\n\tpath = /tmp/evil\n",
        )
        .unwrap();
        let found = check_config_include(&latin1_inc).expect("must catch legacy includeIf");
        assert!(found.starts_with("includeif.gitdir:/tmp/caf") && found.ends_with("/.path"));

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn lfs_config_allows_inert_and_blocks_extensions_and_symlinks() {
        let d = tmp_dir("lfs");
        assert!(!check_lfs_config(&d));

        // Every allowlisted key from src/lfs-allowlist.json is accepted, including legacy-encoded values.
        let allow = lfs_allowlist();
        assert!(!allow.plain.is_empty() && !allow.subsection.is_empty());
        let mut cfg = Vec::from(&b"[lfs]\n# caf\xe9\n"[..]);
        for key in &allow.plain {
            cfg.extend_from_slice(format!("\t{key} = val-").as_bytes());
            cfg.push(0xe9);
            cfg.push(b'\n');
        }
        cfg.extend_from_slice(b"[lfs \"https://example.com/caf\xe9\"]\n");
        for key in &allow.subsection {
            cfg.extend_from_slice(format!("\t{key} = true\n").as_bytes());
        }
        fs::write(d.join(".lfsconfig"), &cfg).unwrap();
        assert!(!check_lfs_config(&d));

        fs::write(
            d.join(".lfsconfig"),
            "[lfs \"extension.evil\"]\n\tclean = /bin/sh\n",
        )
        .unwrap();
        assert!(check_lfs_config(&d));

        fs::write(d.join(".lfsconfig"), "[lfs]\n\tcustomtransfer = evil\n").unwrap();
        assert!(check_lfs_config(&d));

        fs::write(d.join(".lfsconfig"), "[include]\n").unwrap();
        assert!(check_lfs_config(&d));

        fs::remove_file(d.join(".lfsconfig")).unwrap();
        let outside = d.join("outside");
        fs::write(&outside, "[lfs]\n\turl = https://example.com\n").unwrap();
        symlink(&outside, d.join(".lfsconfig")).unwrap();
        assert!(check_lfs_config(&d));

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn nested_repo_detects_dotgit_and_bare_without_following_symlinks() {
        let d = tmp_dir("nested");
        fs::create_dir_all(d.join("src/a")).unwrap();
        assert!(!has_nested_repo(&d).unwrap());

        // Symlink to an external bare repo must NOT be followed.
        let ext = tmp_dir("extbare");
        fs::write(ext.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::create_dir_all(ext.join("objects")).unwrap();
        fs::write(ext.join("config"), "[core]\n").unwrap();
        symlink(&ext, d.join("src/link")).unwrap();
        assert!(!has_nested_repo(&d).unwrap());

        // Real nested bare repo MUST be detected.
        let bare = d.join("src/bare");
        fs::create_dir_all(bare.join("objects")).unwrap();
        fs::write(bare.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(bare.join("config"), "[core]\n").unwrap();
        assert!(has_nested_repo(&d).unwrap());

        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&ext);
    }

    #[test]
    fn pinned_walk_catches_symlinks_and_hardlinks_and_exempts_sibling_index() {
        let d = tmp_dir("pinned");
        let common = d.join(".git");
        let wt_a = common.join("worktrees/a");
        let wt_b = common.join("worktrees/b");
        fs::create_dir_all(common.join("refs/heads")).unwrap();
        fs::create_dir_all(common.join("objects/pack")).unwrap();
        fs::create_dir_all(&wt_a).unwrap();
        fs::create_dir_all(&wt_b).unwrap();
        fs::write(common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(wt_a.join("HEAD"), "ref: refs/heads/a\n").unwrap();
        fs::write(wt_b.join("HEAD"), "ref: refs/heads/b\n").unwrap();
        fs::write(wt_b.join("index"), b"idx").unwrap();

        // Hard-linking sibling worktree b's index is exempted when checking worktree a.
        fs::hard_link(wt_b.join("index"), d.join("sibling-copy")).unwrap();
        let res1 = pinned_walk(&common, &wt_a, true);
        assert!(
            res1.ok,
            "expected sibling index hardlink exempt: {:?}",
            res1.swapped
        );

        // Hard-linking worktree a's OWN index MUST fail!
        fs::write(wt_a.join("index"), b"own").unwrap();
        fs::hard_link(wt_a.join("index"), d.join("own-copy")).unwrap();
        let res2 = pinned_walk(&common, &wt_a, true);
        assert!(!res2.ok);
        assert!(res2
            .swapped
            .iter()
            .any(|s| s.path.ends_with("worktrees/a/index")));
        fs::remove_file(d.join("own-copy")).unwrap();

        // Symlink inside refs/heads MUST fail!
        let target = d.join("outside.txt");
        fs::write(&target, "x").unwrap();
        symlink(&target, common.join("refs/heads/evil")).unwrap();
        let res3 = pinned_walk(&common, &wt_a, true);
        assert!(!res3.ok);
        assert!(res3
            .swapped
            .iter()
            .any(|s| s.path.ends_with("refs/heads/evil")));

        let _ = fs::remove_dir_all(&d);
    }
}
