//! Native hardened Git checks (Slice 1 — replaces JS `pinnedWalk`, `nestedRepository`,
//! `includeIn`, and `lfsExtensionIn` in `src/teardown-git.ts`).
//!
//! Exposed BOTH as async RPC endpoints on `toolroll-engine serve` (executed on Tokio's
//! blocking pool so neither the engine runtime nor Node's event loop ever stalls) AND via
//! the `toolroll-engine git-check <pinned|nested|config-include|lfs-config>` subcommand
//! for synchronous callers (`viewedGitSync`/`checkoutGitSync`/`checkoutIncludes`) and
//! daemon-less CLI commands.

use serde::Serialize;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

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

const INERT_LFS_PLAIN: &[&str] = &[
    "url",
    "pushurl",
    "fetchinclude",
    "fetchexclude",
    "locksverify",
    "repositoryformatversion",
    "setlockablereadonly",
    "skipdownloaderrors",
    "concurrenttransfers",
];

const INERT_LFS_SUBSECTION: &[&str] = &["access", "locksverify"];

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
fn read_regular_file(path: &Path) -> Option<String> {
    let mut opts = fs::OpenOptions::new();
    opts.read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file: File = opts.open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_CONFIG_BYTES {
        return None;
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > MAX_CONFIG_BYTES {
        return None;
    }
    String::from_utf8(buf).ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedKey {
    section: String,
    subsection: Option<String>,
    variable: String,
    full_lower: String,
}

/// Strict pure-Rust Git config parser (matches `git config --no-includes --name-only --list`
/// for section headers, subsection escaping, deprecated dot subsections, line continuations,
/// quoted values, and comments). Fails closed (`Err(())`) on any syntax error.
fn parse_git_config_keys(text: &str) -> Result<Vec<ParsedKey>, ()> {
    let bytes = text.as_bytes();
    if bytes.contains(&0) {
        return Err(());
    }
    let mut pos = 0usize;
    let len = bytes.len();
    // Skip UTF-8 BOM if present.
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        pos = 3;
    }

    let mut cur_section: Option<(String, Option<String>)> = None;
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
                return Err(());
            }
            let raw_sec = std::str::from_utf8(&bytes[sec_start..pos]).map_err(|_| ())?;
            let (section, mut subsection) = if let Some(dot) = raw_sec.find('.') {
                let s = raw_sec[..dot].to_ascii_lowercase();
                let sub = raw_sec[dot + 1..].to_ascii_lowercase();
                if s.is_empty() {
                    return Err(());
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
                    return Err(());
                }
                pos += 1;
                let mut sub = String::new();
                let mut closed = false;
                while pos < len {
                    let ch = bytes[pos];
                    if ch == b'\n' || ch == b'\r' {
                        return Err(());
                    }
                    if ch == b'"' {
                        pos += 1;
                        closed = true;
                        break;
                    }
                    if ch == b'\\' {
                        pos += 1;
                        if pos >= len || bytes[pos] == b'\n' {
                            return Err(());
                        }
                        sub.push(bytes[pos] as char);
                        pos += 1;
                    } else {
                        let ch_str = std::str::from_utf8(&bytes[pos..])
                            .map_err(|_| ())?
                            .chars()
                            .next()
                            .ok_or(())?;
                        sub.push(ch_str);
                        pos += ch_str.len_utf8();
                    }
                }
                if !closed {
                    return Err(());
                }
                subsection = Some(sub);
            }
            if pos >= len || bytes[pos] != b']' {
                return Err(());
            }
            pos += 1;
            cur_section = Some((section, subsection));
            continue;
        }

        // Variable assignment: requires active section.
        let Some((ref sec, ref sub)) = cur_section else {
            return Err(());
        };
        if !bytes[pos].is_ascii_alphabetic() {
            return Err(());
        }
        let var_start = pos;
        while pos < len && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'-') {
            pos += 1;
        }
        let variable = std::str::from_utf8(&bytes[var_start..pos])
            .map_err(|_| ())?
            .to_ascii_lowercase();
        while pos < len && matches!(bytes[pos], b' ' | b'\t') {
            pos += 1;
        }
        if pos < len && bytes[pos] == b'=' {
            pos += 1;
            // Parse value with quote and line-continuation handling until unquoted newline/comment.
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
                        return Err(());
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
                        return Err(());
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
                    return Err(());
                }
                pos += 1;
            }
            if in_quote {
                return Err(());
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
            return Err(());
        }

        let full_lower = match sub {
            Some(s) => format!("{sec}.{}.{variable}", s.to_ascii_lowercase()),
            None => format!("{sec}.{variable}"),
        };
        keys.push(ParsedKey {
            section: sec.clone(),
            subsection: sub.clone(),
            variable,
            full_lower,
        });
    }

    Ok(keys)
}

fn has_raw_include_section(text: &str) -> bool {
    for line in text.lines() {
        let t = line.trim_start();
        if let Some(rest) = t.strip_prefix('[') {
            let r = rest.trim_start();
            let lower: String = r.chars().take(12).collect::<String>().to_ascii_lowercase();
            if lower.starts_with("include") {
                let after = lower.as_bytes().get(7).copied();
                if matches!(
                    after,
                    None | Some(b']') | Some(b' ') | Some(b'\t') | Some(b'.')
                ) {
                    return true;
                }
                if lower.starts_with("includeif") {
                    let after_if = lower.as_bytes().get(9).copied();
                    if matches!(
                        after_if,
                        None | Some(b']') | Some(b' ') | Some(b'\t') | Some(b'.')
                    ) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Exact parity with `src/teardown-git.ts` `includeIn(path)`:
/// returns `None` when the file is a valid plain git config with no includes, or `Some(reason)`
/// (either lowercased `include.path`/`includeif.*.path`, `"include"`, or `"an unreadable file"`).
pub fn check_config_include(path: &Path) -> Option<String> {
    let Some(text) = read_regular_file(path) else {
        return Some("an unreadable file".to_string());
    };
    let Ok(keys) = parse_git_config_keys(&text) else {
        return Some("an unreadable file".to_string());
    };
    for key in &keys {
        if (key.section == "include" && key.subsection.is_none() && key.variable == "path")
            || (key.section == "includeif" && key.variable == "path")
        {
            return Some(key.full_lower.clone());
        }
    }
    if has_raw_include_section(&text) {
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
    let Some(text) = read_regular_file(&path) else {
        return true;
    };
    let Ok(keys) = parse_git_config_keys(&text) else {
        return true;
    };
    for key in &keys {
        if key.section == "include" || key.section == "includeif" {
            return true;
        }
        if key.section == "lfs" {
            let inert = match key.subsection {
                None => INERT_LFS_PLAIN.contains(&key.variable.as_str()),
                Some(_) => INERT_LFS_SUBSECTION.contains(&key.variable.as_str()),
            };
            if !inert {
                return true;
            }
        }
    }
    has_raw_include_section(&text)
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
            Some("an unreadable file")
        );

        let link = d.join("link.cfg");
        symlink(&ok, &link).unwrap();
        assert_eq!(
            check_config_include(&link).as_deref(),
            Some("an unreadable file")
        );

        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn lfs_config_allows_inert_and_blocks_extensions_and_symlinks() {
        let d = tmp_dir("lfs");
        assert!(!check_lfs_config(&d));

        fs::write(
            d.join(".lfsconfig"),
            "[lfs]\n\turl = https://example.com/lfs\n\tfetchexclude = *.bin\n",
        )
        .unwrap();
        assert!(!check_lfs_config(&d));

        fs::write(
            d.join(".lfsconfig"),
            "[lfs \"extension.evil\"]\n\tclean = /bin/sh\n",
        )
        .unwrap();
        assert!(check_lfs_config(&d));

        fs::write(d.join(".lfsconfig"), "[lfs]\n\tcustomtransfer = evil\n").unwrap();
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
