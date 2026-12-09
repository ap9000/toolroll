//! Landed-work cleanup & serialized branch deletion (replacing core logic in
//! `src/landed-cleanup.ts` and `src/remote-main.ts`, and deleting `src/landing-holds.ts`).
//!
//! - Branch deletion is serialized with claim acquisition across every process & thread via:
//!   1. `Scheduler::try_acquire_engine_landing_holds` (in-memory scheduler barrier)
//!   2. P0 `housekeeping_cursor('landing_hold:<task_ref>')` with 30 s TTL (checked inside
//!      `claim.ts`'s `BEGIN IMMEDIATE` transaction via `store.isLandingHeld`)
//!   3. OS `CheckoutLock` on `realpath(repo)` (shared with `worktree_pool::lease`).
//! - `finish_landed` persists its resume cursor in `housekeeping_cursor('landed-resume:<repo>')`.

use crate::backup::{iso_from_ms, now_epoch_ms, resolve_lexical};
use crate::checkout_cleanup::{
    kept_for, list_worktrees_conn, pull_request_merge_for_run, task_branches, task_statuses,
    TaskStatuses,
};
use crate::git_view::{
    run_teardown_git, run_teardown_git_checked, run_teardown_git_with_timeout,
    wait_child_and_drain_bounded, CheckoutLock, GitExecResult,
};
use crate::retention::COMPLETION_ACTION;
use crate::scheduler::Scheduler;
use crate::worktree_pool::{
    branch_created_message, PoolContext, RemoveCleanOutcome, WorktreeRow, SCOUT_PREFIX,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

pub const LANDED_CLEANED_ACTION: &str = "landed work cleaned up";
pub const LANDED_ACTOR: &str = "system:landed";
pub const AUTO_LOOKS: usize = 20;
pub const AUTO_ITEMS: usize = 40;
pub const LANDED_PASS_MS: u64 = 60_000;
pub const LANDING_HOLD_TTL_MS: i64 = 60_000;
pub const UPDATE_REF_TIMEOUT_MS: u64 = 10_000;
pub const LANDING_HOLD_SAFETY_MARGIN_MS: i64 = 2_000;

#[cfg(test)]
std::thread_local! {
    static TEST_LANDING_HOLD_TTL_MS: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
    static TEST_UPDATE_REF_TIMEOUT_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}

fn effective_landing_hold_ttl_ms() -> i64 {
    #[cfg(test)]
    {
        if let Some(v) = TEST_LANDING_HOLD_TTL_MS.with(|c| c.get()) {
            return v;
        }
    }
    LANDING_HOLD_TTL_MS
}

fn effective_update_ref_timeout_ms() -> u64 {
    #[cfg(test)]
    {
        if let Some(v) = TEST_UPDATE_REF_TIMEOUT_MS.with(|c| c.get()) {
            return v;
        }
    }
    UPDATE_REF_TIMEOUT_MS
}
pub const REMOTE_LS_TIMEOUT_MS: u64 = 20_000;
pub const REMOTE_FETCH_TIMEOUT_MS: u64 = 60_000;
pub const LOCAL_PRIVATE_GIT_TIMEOUT_MS: u64 = 20_000;
const MAX_PRIVATE_GIT_OUTPUT_BYTES: u64 = 16 * 1024 * 1024;
pub const REMOTE_MAINS_FOLDER: &str = ".remote-mains";
pub const NO_RECORDED_REMOTE: &str = "the project has no recorded remote";
pub const REMOTE_MOVED: &str = "The repository moved: its address now redirects. Update the project's remote in Toolroll (Settings → Projects), then try again.";
const REMOTE_UNREAD: &str = "Toolroll couldn't read the project's remote main";
const REMOTE_MAIN_REF: &str = "refs/toolroll/remote-main";
const MAIN_REF: &str = "refs/heads/main";

const BACKLOG_PREFIXES: &[&str] = &["toolroll/", "toolroll-plan/", "standing-orders/"];
const TASK_PREFIXES: &[&str] = &[
    "toolroll/",
    "standing-orders/",
    "toolroll-plan/",
    "standing-orders-plan/",
];

const ENV_ALLOWLIST: &[&str] = &[
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "SSH_AUTH_SOCK",
    "HTTPS_PROXY",
    "https_proxy",
    "NO_PROXY",
    "no_proxy",
];

fn hex_lower(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn is_sha40(s: &str) -> bool {
    s.len() == 40
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_sha40_or_64(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64)
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestFact {
    pub merged: bool,
    pub head_sha: Option<String>,
    pub number: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum LandedProof {
    Proven {
        landed: bool,
        how: String,
        reason: String,
        trusted: bool,
    },
    NotProven {
        landed: bool,
        why: String,
    },
}

impl LandedProof {
    pub fn proven(how: &str, reason: String, trusted: bool) -> Self {
        Self::Proven {
            landed: true,
            how: how.to_string(),
            reason,
            trusted,
        }
    }

    pub fn not_proven(why: impl Into<String>) -> Self {
        Self::NotProven {
            landed: false,
            why: why.into(),
        }
    }

    pub fn is_landed(&self) -> bool {
        matches!(self, Self::Proven { .. })
    }

    pub fn why(&self) -> Option<&str> {
        match self {
            Self::NotProven { why, .. } => Some(why.as_str()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedTarget {
    pub kind: String,
    pub target: String,
    pub expect: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedKeep {
    pub repo: String,
    pub what: String,
    pub why: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedBranch {
    pub repo: String,
    pub branch: String,
    pub oid: String,
    pub how: String,
    pub reason: String,
    pub checkout: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedStep {
    pub kind: String,
    pub repo: String,
    pub target: String,
    pub task_id: Option<String>,
    pub outcome: String,
    pub why: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedItem {
    pub id: i64,
    pub cleanup: i64,
    pub kind: String,
    pub repo: String,
    pub target: String,
    pub expect: String,
    pub task_id: Option<String>,
    pub run_id: Option<i64>,
    pub head: String,
    pub reason: String,
    pub actor: String,
    pub why: Option<String>,
    pub completed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedSummaryWaiting {
    pub target: String,
    pub why: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedSummary {
    pub completed: i64,
    pub checkouts: i64,
    pub branches: i64,
    pub waiting: Vec<LandedSummaryWaiting>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchDeletionResult {
    pub outcome: String,
    pub why: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeCursor {
    pub cleanup: i64,
    pub kind: String,
    pub id: i64,
}

// ---- Remote URL validation & hardened private remote-main reader ------------------------------

fn is_loopback_host(hostname: &str) -> bool {
    let mut host = hostname.to_ascii_lowercase();
    if host.starts_with('[') && host.ends_with(']') && host.len() >= 2 {
        host = host[1..host.len() - 1].to_string();
    }
    while host.ends_with('.') {
        host.pop();
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    if !host.contains(':') {
        let parts: Vec<&str> = host.split('.').collect();
        if !parts.is_empty()
            && parts.len() <= 4
            && parts.iter().all(|p| {
                !p.is_empty()
                    && (p
                        .strip_prefix("0x")
                        .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
                        || p.bytes().all(|b| b.is_ascii_digit()))
            })
        {
            let mut values = Vec::with_capacity(parts.len());
            for p in &parts {
                let v = if let Some(hex) = p.strip_prefix("0x") {
                    u64::from_str_radix(if hex.is_empty() { "0" } else { hex }, 16).unwrap_or(0)
                } else if p.starts_with('0')
                    && p.len() > 1
                    && p.bytes().all(|b| (b'0'..=b'7').contains(&b))
                {
                    u64::from_str_radix(p, 8).unwrap_or(0)
                } else {
                    p.parse::<u64>().unwrap_or(0)
                };
                values.push(v);
            }
            let first = if values.len() == 1 {
                values[0] >> 24
            } else {
                values[0]
            };
            return first == 127 || values.iter().all(|&v| v == 0);
        }
        return false;
    }
    // IPv6 check via std::net::Ipv6Addr
    if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
        if ip.is_loopback() || ip.is_unspecified() {
            return true;
        }
        if let Some(v4) = ip.to_ipv4_mapped() {
            let octets = v4.octets();
            return octets[0] == 127 || octets == [0, 0, 0, 0];
        }
        return false;
    }
    true
}

/// Exact parity with `remoteUrlProblem` in `src/remote-main.ts`.
pub fn remote_url_problem(url: &str) -> Option<&'static str> {
    let refused = "its remote URL isn't one Toolroll fetches from";
    if url.is_empty()
        || url.len() > 2048
        || url.bytes().any(|b| b <= 0x20 || b == 0x7f)
        || url.starts_with('-')
        || url.contains('\\')
    {
        return Some(refused);
    }
    // Reject remote helpers (ext::, fd::, ...), file:, Windows drive paths
    if let Some(idx) = url.find("::") {
        if idx > 0
            && url.as_bytes()[0].is_ascii_alphabetic()
            && url[..idx]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
        {
            return Some(refused);
        }
    }
    if url.len() >= 5 && url[..5].eq_ignore_ascii_case("file:") {
        return Some(refused);
    }
    if url.len() >= 3
        && url.as_bytes()[0].is_ascii_alphabetic()
        && url.as_bytes()[1] == b':'
        && (url.as_bytes()[2] == b'/' || url.as_bytes()[2] == b'\\')
    {
        return Some(refused);
    }

    if let Some(pos) = url.find("://") {
        let scheme = url[..pos].to_ascii_lowercase();
        if scheme != "https" && scheme != "ssh" {
            return Some(refused);
        }
        let rest = &url[pos + 3..];
        if rest.contains('?') || rest.contains('#') {
            return Some(refused);
        }
        let authority = rest.split('/').next().unwrap_or("");
        if authority.is_empty() {
            return Some(refused);
        }
        let host_port = if let Some((userinfo, hp)) = authority.rsplit_once('@') {
            if userinfo.contains(':') || scheme == "https" {
                return Some(refused);
            }
            hp
        } else {
            authority
        };
        let host = if host_port.starts_with('[') {
            let Some(end) = host_port.find(']') else {
                return Some(refused);
            };
            &host_port[..=end]
        } else {
            host_port.split(':').next().unwrap_or("")
        };
        if host.is_empty() || is_loopback_host(host) {
            return Some(refused);
        }
        return None;
    }

    // scp-like ssh: [user@]host:path
    if let Some(colon) = url.find(':') {
        if colon > 0 && colon < url.len() - 1 {
            let prefix = &url[..colon];
            if !prefix.contains('/') {
                let host = match prefix.split_once('@') {
                    Some((user, h)) => {
                        if user.is_empty()
                            || !user.bytes().all(|b| {
                                b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')
                            })
                        {
                            return Some(refused);
                        }
                        h
                    }
                    None => prefix,
                };
                if !host.is_empty()
                    && host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
                    && !is_loopback_host(host)
                {
                    return None;
                }
            }
        }
    }
    Some(refused)
}

pub fn redirected_stderr(stderr: &str) -> bool {
    for code in ["301", "302", "303", "307", "308"] {
        let needle = format!("returned error: {code}");
        if let Some(idx) = stderr.find(&needle) {
            let after = stderr.as_bytes().get(idx + needle.len());
            if after.is_none_or(|b| !b.is_ascii_alphanumeric() && *b != b'_') {
                return true;
            }
        }
    }
    false
}

fn default_credential_helper() -> &'static str {
    if cfg!(target_os = "macos") {
        "osxkeychain"
    } else {
        ""
    }
}

fn hardened_remote_git_args(
    dir: &Path,
    helper: &str,
    file_allow: &str,
    args: &[&str],
) -> Vec<String> {
    let mut out = vec![
        "--git-dir".to_string(),
        dir.to_string_lossy().into_owned(),
        "-c".to_string(),
        "core.hooksPath=/dev/null".to_string(),
        "-c".to_string(),
        "protocol.allow=never".to_string(),
        "-c".to_string(),
        "protocol.https.allow=always".to_string(),
        "-c".to_string(),
        "protocol.ssh.allow=always".to_string(),
        "-c".to_string(),
        format!("protocol.file.allow={file_allow}"),
        "-c".to_string(),
        "protocol.ext.allow=never".to_string(),
        "-c".to_string(),
        "credential.helper=".to_string(),
    ];
    if !helper.is_empty() {
        out.push("-c".to_string());
        out.push(format!("credential.helper={helper}"));
    }
    for kv in [
        "gc.auto=0",
        "maintenance.auto=false",
        "fetch.recurseSubmodules=false",
        "core.fsmonitor=false",
        "http.followRedirects=false",
    ] {
        out.push("-c".to_string());
        out.push(kv.to_string());
    }
    for a in args {
        out.push((*a).to_string());
    }
    out
}

fn effective_timeout_ms(default_ms: u64, deadline: Option<Instant>) -> Option<u64> {
    match deadline {
        None => Some(default_ms),
        Some(dl) => {
            let now = Instant::now();
            if now >= dl {
                None
            } else {
                Some((dl - now).as_millis().min(default_ms as u128).max(1) as u64)
            }
        }
    }
}

fn run_private_git(cwd: &Path, args: &[String]) -> GitExecResult {
    run_private_git_with_timeout(cwd, args, LOCAL_PRIVATE_GIT_TIMEOUT_MS)
}

fn run_private_git_with_timeout(cwd: &Path, args: &[String], timeout_ms: u64) -> GitExecResult {
    let mut cmd = Command::new("git");
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.args(args)
        .current_dir(cwd)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in ENV_ALLOWLIST {
        if let Ok(val) = std::env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_GLOBAL", "/dev/null");
    cmd.env("GIT_NO_REPLACE_OBJECTS", "1");
    cmd.env("GIT_TERMINAL_PROMPT", "0");
    cmd.env("GIT_ASKPASS", "");
    cmd.env("SSH_ASKPASS", "");
    cmd.env(
        "GIT_SSH_COMMAND",
        "ssh -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=2",
    );

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return GitExecResult {
                code: 1,
                stdout: String::new(),
                stderr: e.to_string(),
                timed_out: false,
            };
        }
    };

    wait_child_and_drain_bounded(
        child,
        None,
        Some(MAX_PRIVATE_GIT_OUTPUT_BYTES as usize),
        timeout_ms,
    )
}

fn only_core_config(config: &str) -> bool {
    const CORE_KEYS: &[&str] = &[
        "repositoryformatversion",
        "filemode",
        "bare",
        "ignorecase",
        "precomposeunicode",
        "symlinks",
        "logallrefupdates",
    ];
    let mut bare = false;
    for raw in config.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') {
            if line != "[core]" {
                return false;
            }
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            return false;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_ascii_lowercase();
        if val.is_empty()
            || val.chars().any(char::is_whitespace)
            || !CORE_KEYS.contains(&key.as_str())
        {
            return false;
        }
        if key == "repositoryformatversion" && val != "0" {
            return false;
        }
        if key == "bare" {
            bare = val == "true";
        }
    }
    bare
}

fn private_dir_clean(dir: &Path) -> bool {
    for rel in [
        "shallow",
        "commondir",
        "info/grafts",
        "objects/info/alternates",
        "objects/info/http-alternates",
    ] {
        match fs::symlink_metadata(dir.join(rel)) {
            Ok(_) => return false,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return false,
        }
    }
    true
}

fn private_dir_usable(dir: &Path) -> bool {
    const ALLOWED: &[&str] = &["HEAD", "config", "objects", "refs", "packed-refs", "info"];
    let Some(parent) = dir.parent() else {
        return false;
    };
    let Ok(pm) = fs::symlink_metadata(parent) else {
        return false;
    };
    let Ok(dm) = fs::symlink_metadata(dir) else {
        return false;
    };
    if !pm.is_dir() || pm.file_type().is_symlink() || !dm.is_dir() || dm.file_type().is_symlink() {
        return false;
    }
    let Ok(cm) = fs::symlink_metadata(dir.join("config")) else {
        return false;
    };
    let Ok(hm) = fs::symlink_metadata(dir.join("HEAD")) else {
        return false;
    };
    let Ok(om) = fs::symlink_metadata(dir.join("objects")) else {
        return false;
    };
    let Ok(rm) = fs::symlink_metadata(dir.join("refs")) else {
        return false;
    };
    if !cm.is_file()
        || !hm.is_file()
        || !om.is_dir()
        || !rm.is_dir()
        || cm.len() > 4096
        || hm.len() > 256
    {
        return false;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !ALLOWED.contains(&name.as_str()) {
            return false;
        }
        if name == "packed-refs"
            && !fs::symlink_metadata(dir.join(&name))
                .map(|m| m.is_file())
                .unwrap_or(false)
        {
            return false;
        }
        if name == "info"
            && !fs::symlink_metadata(dir.join(&name))
                .map(|m| m.is_dir())
                .unwrap_or(false)
        {
            return false;
        }
    }
    let Ok(cfg_text) = fs::read_to_string(dir.join("config")) else {
        return false;
    };
    let Ok(head_text) = fs::read_to_string(dir.join("HEAD")) else {
        return false;
    };
    let head_trim = head_text.trim_end_matches(['\r', '\n']);
    let head_ok = head_trim
        .strip_prefix("ref: refs/")
        .is_some_and(|rest| !rest.is_empty() && !rest.bytes().any(|b| b < 0x20 || b == 0x7f));
    head_ok && only_core_config(&cfg_text) && private_dir_clean(dir)
}

fn main_file_path(dir: &Path) -> PathBuf {
    let mut os = dir.as_os_str().to_os_string();
    os.push(".main");
    PathBuf::from(os)
}

fn read_main_file(dir: &Path) -> Option<String> {
    let p = main_file_path(dir);
    let meta = fs::symlink_metadata(&p).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 64 {
        return None;
    }
    let text = fs::read_to_string(&p).ok()?;
    let trimmed = text.trim();
    is_sha40_or_64(trimmed).then(|| trimmed.to_string())
}

fn write_main_file(dir: &Path, sha: &str) {
    let target = main_file_path(dir);
    let tmp = PathBuf::from(format!(
        "{}.{}.tmp",
        target.to_string_lossy(),
        std::process::id()
    ));
    let _ = fs::remove_file(&tmp);
    if let Ok(mut f) = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
    {
        if writeln!(f, "{sha}").is_ok() && fs::rename(&tmp, &target).is_ok() {
            return;
        }
    }
    let _ = fs::remove_file(&tmp);
}

pub struct RemoteMainHandle {
    pub url: String,
    pub git_dir: PathBuf,
    pub main: String,
    helper: String,
    brought_refs: Vec<String>,
}

impl RemoteMainHandle {
    pub fn git(&self, args: &[&str]) -> GitExecResult {
        let full = hardened_remote_git_args(&self.git_dir, &self.helper, "never", args);
        run_private_git(&self.git_dir, &full)
    }

    pub fn bring(&mut self, repo: &Path, head: &str) -> bool {
        if !is_sha40(head) || !repo.is_absolute() {
            return false;
        }
        let check = self.git(&["cat-file", "-e", &format!("{head}^{{commit}}")]);
        if check.code == 0 {
            return true;
        }
        let r = format!("refs/toolroll/results/{head}");
        self.brought_refs.push(r.clone());
        let repo_str = repo.to_string_lossy().into_owned();
        let refspec = format!("+{head}:{r}");
        let full = hardened_remote_git_args(
            &self.git_dir,
            &self.helper,
            "always",
            &[
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-write-fetch-head",
                "--",
                &repo_str,
                &refspec,
            ],
        );
        let fetched = run_private_git(&self.git_dir, &full);
        fetched.code == 0
            && private_dir_clean(&self.git_dir)
            && self
                .git(&["cat-file", "-e", &format!("{head}^{{commit}}")])
                .code
                == 0
    }

    pub fn close(mut self) {
        let refs = std::mem::take(&mut self.brought_refs);
        for r in refs {
            let _ = self.git(&["update-ref", "-d", &r]);
        }
    }
}

pub enum RemoteMainRead {
    Ok(RemoteMainHandle),
    Err { why: String, moved: bool },
}

pub fn read_remote_main(conn: &Connection, evidence_root: &Path, repo: &Path) -> RemoteMainRead {
    read_remote_main_with_deadline(conn, evidence_root, repo, None)
}

pub fn read_remote_main_with_deadline(
    conn: &Connection,
    evidence_root: &Path,
    repo: &Path,
    deadline: Option<Instant>,
) -> RemoteMainRead {
    let repo_str = repo.to_string_lossy().into_owned();
    let url: Option<String> = conn
        .query_row(
            "SELECT remote_url FROM project WHERE path = ?1",
            [&repo_str],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .filter(|s: &String| !s.is_empty());
    let Some(url) = url else {
        return RemoteMainRead::Err {
            why: NO_RECORDED_REMOTE.to_string(),
            moved: false,
        };
    };
    if let Some(problem) = remote_url_problem(&url) {
        return RemoteMainRead::Err {
            why: problem.to_string(),
            moved: false,
        };
    }

    let real_repo = fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf());
    let folder = evidence_root.join(REMOTE_MAINS_FOLDER);
    let mut h = Sha256::new();
    h.update(real_repo.to_string_lossy().as_bytes());
    h.update(b"\0");
    h.update(url.as_bytes());
    let dir_name = hex_lower(&h.finalize())[..32].to_string();
    let dir = folder.join(dir_name);

    if !private_dir_usable(&dir) {
        if let Ok(m) = fs::symlink_metadata(&folder) {
            if !m.is_dir() || m.file_type().is_symlink() {
                let _ = fs::remove_dir_all(&folder).or_else(|_| fs::remove_file(&folder));
            }
        }
        let _ = fs::remove_file(main_file_path(&dir));
        let _ = fs::remove_dir_all(&dir);
        if fs::create_dir_all(&folder).is_err() {
            return RemoteMainRead::Err {
                why: REMOTE_UNREAD.to_string(),
                moved: false,
            };
        }
        let _ = fs::set_permissions(&folder, fs::Permissions::from_mode(0o700));
        let init_args = vec![
            "init".to_string(),
            "--quiet".to_string(),
            "--bare".to_string(),
            "--template=".to_string(),
            dir.to_string_lossy().into_owned(),
        ];
        let made = run_private_git(&folder, &init_args);
        if made.code != 0 || !private_dir_usable(&dir) {
            return RemoteMainRead::Err {
                why: REMOTE_UNREAD.to_string(),
                moved: false,
            };
        }
    }

    let helper = default_credential_helper().to_string();
    let Some(ls_timeout_ms) = effective_timeout_ms(REMOTE_LS_TIMEOUT_MS, deadline) else {
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    };
    let peek = run_private_git_with_timeout(
        &dir,
        &hardened_remote_git_args(&dir, &helper, "never", &["ls-remote", "--", &url, MAIN_REF]),
        ls_timeout_ms,
    );
    if peek.timed_out {
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    }
    if peek.code != 0 && redirected_stderr(&peek.stderr) {
        return RemoteMainRead::Err {
            why: REMOTE_MOVED.to_string(),
            moved: true,
        };
    }
    if !private_dir_clean(&dir) || peek.code != 0 {
        let _ = fs::remove_file(main_file_path(&dir));
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    }
    let Some(remote_head) = peek
        .stdout
        .lines()
        .find(|line| line.ends_with("\trefs/heads/main"))
        .and_then(|line| line.split('\t').next())
        .filter(|sha| is_sha40(sha))
        .map(String::from)
    else {
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    };

    if read_main_file(&dir).as_deref() == Some(remote_head.as_str()) {
        if !private_dir_clean(&dir) {
            let _ = fs::remove_file(main_file_path(&dir));
            return RemoteMainRead::Err {
                why: REMOTE_UNREAD.to_string(),
                moved: false,
            };
        }
        return RemoteMainRead::Ok(RemoteMainHandle {
            url,
            git_dir: dir,
            main: remote_head,
            helper,
            brought_refs: Vec::new(),
        });
    }

    let cur = run_private_git(
        &dir,
        &hardened_remote_git_args(
            &dir,
            &helper,
            "never",
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{REMOTE_MAIN_REF}^{{commit}}"),
            ],
        ),
    );
    if cur.code == 0 && cur.stdout.trim() == remote_head && private_dir_clean(&dir) {
        write_main_file(&dir, &remote_head);
        return RemoteMainRead::Ok(RemoteMainHandle {
            url,
            git_dir: dir,
            main: remote_head,
            helper,
            brought_refs: Vec::new(),
        });
    }

    let _ = fs::remove_file(main_file_path(&dir));
    let refspec = format!("+{MAIN_REF}:{REMOTE_MAIN_REF}");
    let Some(fetch_timeout_ms) = effective_timeout_ms(REMOTE_FETCH_TIMEOUT_MS, deadline) else {
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    };
    let fetched = run_private_git_with_timeout(
        &dir,
        &hardened_remote_git_args(
            &dir,
            &helper,
            "never",
            &[
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-write-fetch-head",
                "--",
                &url,
                &refspec,
            ],
        ),
        fetch_timeout_ms,
    );
    if fetched.timed_out {
        let _ = fs::remove_file(main_file_path(&dir));
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    }
    if fetched.code != 0 && redirected_stderr(&fetched.stderr) {
        return RemoteMainRead::Err {
            why: REMOTE_MOVED.to_string(),
            moved: true,
        };
    }
    if fetched.code != 0 || !private_dir_clean(&dir) {
        let _ = fs::remove_file(main_file_path(&dir));
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    }
    let resolved = run_private_git(
        &dir,
        &hardened_remote_git_args(
            &dir,
            &helper,
            "never",
            &[
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{REMOTE_MAIN_REF}^{{commit}}"),
            ],
        ),
    );
    let main = resolved.stdout.trim().to_string();
    if !is_sha40(&main) || !private_dir_clean(&dir) {
        let _ = fs::remove_file(main_file_path(&dir));
        return RemoteMainRead::Err {
            why: REMOTE_UNREAD.to_string(),
            moved: false,
        };
    }
    write_main_file(&dir, &main);
    RemoteMainRead::Ok(RemoteMainHandle {
        url,
        git_dir: dir,
        main,
        helper,
        brought_refs: Vec::new(),
    })
}

/// Remove up to `limit` leftover `.remote-main-XXXXXX` folders older than `older_than_ms`.
pub fn sweep_remote_main_leftovers(
    evidence_root: &Path,
    older_than_ms: i64,
    limit: usize,
) -> Vec<String> {
    let Ok(rd) = fs::read_dir(evidence_root) else {
        return Vec::new();
    };
    let mut names: Vec<String> = rd
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    let mut removed = Vec::new();
    for name in names {
        if removed.len() >= limit {
            break;
        }
        let Some(suffix) = name.strip_prefix(".remote-main-") else {
            continue;
        };
        if suffix.len() != 6 || !suffix.bytes().all(|b| b.is_ascii_alphanumeric()) {
            continue;
        }
        let path = evidence_root.join(&name);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        let mtime_ms = mtime
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(older_than_ms);
        if mtime_ms >= older_than_ms {
            continue;
        }
        if fs::remove_dir_all(&path).is_ok() {
            removed.push(path.to_string_lossy().into_owned());
        }
    }
    removed
}

// ---- Git helpers through hardened FrozenGitView / teardown git --------------------------------

fn teardown_git_in_home(
    cwd: &Path,
    args: &[&str],
    binding_repo: Option<&Path>,
    home: &Path,
) -> GitExecResult {
    run_teardown_git(cwd, args, binding_repo, home, Some("landed cleanup"))
}

fn teardown_git_in_home_with_timeout(
    cwd: &Path,
    args: &[&str],
    binding_repo: Option<&Path>,
    home: &Path,
    timeout_ms: u64,
) -> GitExecResult {
    run_teardown_git_with_timeout(
        cwd,
        args,
        binding_repo,
        home,
        Some("landed cleanup"),
        timeout_ms,
    )
}

fn teardown_git(cwd: &Path, args: &[&str], binding_repo: Option<&Path>) -> GitExecResult {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    teardown_git_in_home(cwd, args, binding_repo, &home)
}

fn commit_of(git: &dyn Fn(&[&str]) -> GitExecResult, r: &str) -> Result<Option<String>, ()> {
    let spec = format!("{r}^{{commit}}");
    let found = git(&["rev-parse", "--verify", "--quiet", &spec]);
    if found.code == 1 && found.stdout.trim().is_empty() {
        return Ok(None);
    }
    let oid = found.stdout.trim();
    if found.code == 0 && is_sha40(oid) {
        Ok(Some(oid.to_string()))
    } else {
        Err(())
    }
}

fn within(git: &dyn Fn(&[&str]) -> GitExecResult, older: &str, newer: &str) -> Option<bool> {
    if older == newer {
        return Some(true);
    }
    let res = git(&["merge-base", "--is-ancestor", older, newer]);
    match res.code {
        0 => Some(true),
        1 => Some(false),
        _ => None,
    }
}

fn tree_of(
    git: &dyn Fn(&[&str]) -> GitExecResult,
    commit: &str,
) -> Option<HashMap<String, String>> {
    let listed = git(&["ls-tree", "-r", "-z", "--full-tree", commit]);
    if listed.code != 0 {
        return None;
    }
    let mut entries = HashMap::new();
    for line in listed.stdout.split('\0') {
        if line.is_empty() {
            continue;
        }
        let (left, path) = line.split_once('\t')?;
        let mut parts = left.split(' ');
        let mode = parts.next()?;
        let _kind = parts.next()?;
        let oid = parts.next()?;
        entries.insert(path.to_string(), format!("{mode} {oid}"));
    }
    Some(entries)
}

fn work_in(
    git: &dyn Fn(&[&str]) -> GitExecResult,
    head: &str,
    main: &str,
    trusted: bool,
) -> LandedProof {
    match within(git, head, main) {
        None => return LandedProof::not_proven("git couldn't compare it with main"),
        Some(true) => {
            return LandedProof::proven("in-main", "its commits are in main".to_string(), trusted)
        }
        Some(false) => {}
    }
    let forked = git(&["merge-base", head, main]);
    let base = forked.stdout.trim();
    if forked.code != 0 || !is_sha40(base) {
        return LandedProof::not_proven(if forked.code == 1 {
            "it shares no history with main"
        } else {
            "git couldn't compare it with main"
        });
    }
    let changed = git(&[
        "diff-tree",
        "-r",
        "-z",
        "--name-only",
        "--no-renames",
        "--no-commit-id",
        base,
        head,
    ]);
    if changed.code != 0 {
        return LandedProof::not_proven("git couldn't list its changes");
    }
    let paths: HashSet<&str> = changed
        .stdout
        .split('\0')
        .filter(|p| !p.is_empty())
        .collect();
    if paths.is_empty() {
        return LandedProof::not_proven("it changed nothing main lacks");
    }
    let (Some(ours), Some(theirs)) = (tree_of(git, head), tree_of(git, main)) else {
        return LandedProof::not_proven("git couldn't read its files");
    };
    if paths.iter().any(|p| ours.get(*p) != theirs.get(*p)) {
        return LandedProof::not_proven("its changes aren't all in main");
    }
    LandedProof::proven(
        "content-in-main",
        "its changes are already in main".to_string(),
        trusted,
    )
}

fn merged_proof(head: &str, pr: Option<&PullRequestFact>) -> Option<LandedProof> {
    let pr = pr?;
    if pr.merged && pr.head_sha.as_deref() == Some(head) {
        let reason = match pr.number {
            None => "its pull request merged".to_string(),
            Some(n) => format!("pull request #{n} merged"),
        };
        Some(LandedProof::proven("merged", reason, true))
    } else {
        None
    }
}

pub fn landed_proof_local(
    repo: &Path,
    head: Option<&str>,
    pr: Option<&PullRequestFact>,
    state_dir: Option<&Path>,
) -> LandedProof {
    let Some(head) = head.filter(|h| is_sha40(h)) else {
        return LandedProof::not_proven("it has no saved commit");
    };
    if let Some(m) = merged_proof(head, pr) {
        return m;
    }
    let _ = state_dir;
    let git = |args: &[&str]| teardown_git(repo, args, None);
    let main = match commit_of(&git, MAIN_REF) {
        Err(()) => return LandedProof::not_proven("git couldn't read main"),
        Ok(None) => return LandedProof::not_proven("the project has no local main branch"),
        Ok(Some(m)) => m,
    };
    let exists = git(&["cat-file", "-e", &format!("{head}^{{commit}}")]);
    if exists.code != 0 {
        return LandedProof::not_proven("its commit isn't in the repository");
    }
    work_in(&git, head, &main, false)
}

pub fn remote_landed_proof_conn(
    conn: &Connection,
    evidence_root: &Path,
    repo: &Path,
    head: Option<&str>,
    pr: Option<&PullRequestFact>,
) -> LandedProof {
    remote_landed_proof_with_deadline(conn, evidence_root, repo, head, pr, None)
}

pub fn remote_landed_proof_with_deadline(
    conn: &Connection,
    evidence_root: &Path,
    repo: &Path,
    head: Option<&str>,
    pr: Option<&PullRequestFact>,
    deadline: Option<Instant>,
) -> LandedProof {
    let Some(head) = head.filter(|h| is_sha40(h)) else {
        return LandedProof::not_proven("it has no saved commit");
    };
    if let Some(m) = merged_proof(head, pr) {
        return m;
    }
    let mut handle = match read_remote_main_with_deadline(conn, evidence_root, repo, deadline) {
        RemoteMainRead::Ok(h) => h,
        RemoteMainRead::Err { why, .. } => return LandedProof::not_proven(why),
    };
    if !handle.bring(repo, head) {
        handle.close();
        return LandedProof::not_proven("its commit couldn't be compared with the remote main");
    }
    let main = handle.main.clone();
    let proof = work_in(&|args| handle.git(args), head, &main, true);
    handle.close();
    proof
}

pub fn local_branches(repo: &Path, _state_dir: Option<&Path>) -> Option<HashMap<String, String>> {
    let listed = teardown_git(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)",
            "refs/heads/",
        ],
        None,
    );
    if listed.code != 0 {
        return None;
    }
    let mut out = HashMap::new();
    for line in listed.stdout.lines() {
        let Some((r, oid)) = line.split_once('\0') else {
            continue;
        };
        if let Some(name) = r.strip_prefix("refs/heads/") {
            if is_sha40(oid) {
                out.insert(name.to_string(), oid.to_string());
            }
        }
    }
    Some(out)
}

pub fn checked_out(repo: &Path, state_dir: Option<&Path>) -> Option<HashMap<String, String>> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    checked_out_in_home(repo, state_dir, &home)
}

fn checked_out_in_home(
    repo: &Path,
    _state_dir: Option<&Path>,
    home: &Path,
) -> Option<HashMap<String, String>> {
    let listed = teardown_git_in_home(repo, &["worktree", "list", "--porcelain"], None, home);
    if listed.code != 0 {
        return None;
    }
    let mut out = HashMap::new();
    let mut path = String::new();
    for line in listed.stdout.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            path = p.to_string();
        } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
            out.insert(b.to_string(), path.clone());
        }
    }
    Some(out)
}

fn branch_birth(repo: &Path, name: &str, _state_dir: Option<&Path>) -> Result<i64, String> {
    if name.starts_with(SCOUT_PREFIX) {
        return Err("it is a scout's branch".to_string());
    }
    let r = format!("refs/heads/{name}");
    let log = teardown_git(
        repo,
        &[
            "reflog",
            "show",
            "--date=unix",
            "--format=%gd%x00%gs",
            &r,
            "--",
        ],
        None,
    );
    let last = log.stdout.trim_end().lines().last().unwrap_or("");
    let (selector, msg) = last.split_once('\0').unwrap_or(("", ""));
    let ts = selector
        .rsplit_once("@{")
        .and_then(|(_, rest)| rest.strip_suffix('}'))
        .and_then(|n| n.parse::<i64>().ok());
    match ts {
        Some(secs) if log.code == 0 && msg == branch_created_message(name) => Ok(secs * 1000),
        _ => Err("Toolroll has no record of creating it".to_string()),
    }
}

fn is_default_branch(repo: &Path, name: &str, _state_dir: Option<&Path>) -> Option<bool> {
    if name == "main" || name == "master" {
        return Some(true);
    }
    let origin = teardown_git(
        repo,
        &["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
        None,
    );
    if origin.code == 0 {
        let r = origin.stdout.trim();
        return r
            .strip_prefix("refs/remotes/origin/")
            .map(|def| def == name);
    }
    if origin.code != 1 {
        return None;
    }
    let parent = teardown_git(repo, &["symbolic-ref", "--quiet", "HEAD"], None);
    let r = parent.stdout.trim();
    if parent.code == 0 {
        r.strip_prefix("refs/heads/").map(|def| def == name)
    } else {
        None
    }
}

// ---- SQLite helpers for landed cleanup -------------------------------------------------------

fn lookup_ref_id(conn: &Connection, external_id: &str) -> Option<i64> {
    conn.query_row(
        "SELECT id FROM task_ref WHERE backend = 'built-in' AND external_id = ?1 LIMIT 1",
        [external_id],
        |r| r.get(0),
    )
    .optional()
    .ok()
    .flatten()
}

struct TaskFamilyInfo {
    cur_ref: i64,
    cur_repo: Option<String>,
    cur_state: Option<String>,
    versions: Vec<String>,
}

/// Find the revision family of `task_id`.
fn task_family_versions(conn: &Connection, task_id: &str) -> Option<TaskFamilyInfo> {
    // Walk up revision_of to find root, then walk down to find all versions.
    let mut root = task_id.to_string();
    let mut seen = HashSet::new();
    seen.insert(root.clone());
    loop {
        let parent: Option<String> = conn
            .query_row(
                "SELECT revision_of FROM task_ref WHERE backend = 'built-in' AND external_id = ?1 LIMIT 1",
                [&root],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .ok()
            .flatten()
            .flatten();
        match parent {
            Some(p) if seen.insert(p.clone()) => root = p,
            _ => break,
        }
    }
    let mut stmt = conn
        .prepare(
            "WITH RECURSIVE fam(ext) AS (\
                SELECT ?1 \
                UNION SELECT r.external_id FROM task_ref r JOIN fam ON r.revision_of = fam.ext WHERE r.backend = 'built-in'\
             ) \
             SELECT r.id, r.external_id, r.repo, t.state, t.created_at \
             FROM fam JOIN task_ref r ON r.external_id = fam.ext AND r.backend = 'built-in' \
             LEFT JOIN task t ON t.id = r.external_id \
             ORDER BY COALESCE(t.created_at, '') ASC, r.id ASC",
        )
        .ok()?;
    let rows: Vec<(i64, String, Option<String>, Option<String>)> = stmt
        .query_map([&root], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .ok()?
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    let last = rows.last()?;
    let versions: Vec<String> = rows.iter().map(|r| r.1.clone()).collect();
    Some(TaskFamilyInfo {
        cur_ref: last.0,
        cur_repo: last.2.clone(),
        cur_state: last.3.clone(),
        versions,
    })
}

fn family_branches(versions: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for v in versions {
        for b in task_branches(v) {
            if seen.insert(b.clone()) {
                names.push(b);
            }
        }
        let plan = format!("toolroll-plan/{v}");
        if seen.insert(plan.clone()) {
            names.push(plan);
        }
    }
    names
}

fn allowed_branch(conn: &Connection, item: &LandedItem, name: &str) -> bool {
    if name == "main" || name == "master" || name.starts_with(SCOUT_PREFIX) {
        return false;
    }
    let Some(ref tid) = item.task_id else {
        return item.run_id.is_none() && BACKLOG_PREFIXES.iter().any(|p| name.starts_with(p));
    };
    let Some(fam) = task_family_versions(conn, tid) else {
        return false;
    };
    item.run_id.is_some()
        && fam.cur_repo.as_deref() == Some(item.repo.as_str())
        && family_branches(&fam.versions).iter().any(|b| b == name)
}

fn still_current(conn: &Connection, item: &LandedItem) -> bool {
    let (Some(ref tid), Some(run_id)) = (&item.task_id, item.run_id) else {
        return item.task_id.is_none() && item.run_id.is_none();
    };
    let Some(fam) = task_family_versions(conn, tid) else {
        return false;
    };
    if fam.cur_state.as_deref() != Some("done") {
        return false;
    }
    let latest: Option<i64> = conn
        .query_row(
            "SELECT MAX(id) FROM run WHERE task_ref = ?1 AND finished_at IS NOT NULL AND role IN ('builder','scout')",
            [fam.cur_ref],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten()
        .flatten();
    latest == Some(run_id)
}

struct RunSummaryRow {
    role: String,
    finished_at: Option<String>,
    head_rev: Option<String>,
    base_rev: Option<String>,
    outcome: Option<String>,
}

fn result_problem(conn: &Connection, run_id: i64, head: &str) -> Option<&'static str> {
    let row = conn
        .query_row(
            "SELECT role, finished_at, head_revision, base_revision, outcome FROM run WHERE id = ?1",
            [run_id],
            |r| {
                Ok(RunSummaryRow {
                    role: r.get(0)?,
                    finished_at: r.get(1)?,
                    head_rev: r.get(2)?,
                    base_rev: r.get(3)?,
                    outcome: r.get(4)?,
                })
            },
        )
        .optional()
        .ok()
        .flatten();
    let Some(row) = row else {
        return Some("its result couldn't be read");
    };
    if row.role != "builder" || row.finished_at.is_none() || row.head_rev.as_deref() != Some(head) {
        return Some("its result couldn't be read");
    }
    if row.outcome.as_deref() == Some("no-change") || row.base_rev.as_deref() == Some(head) {
        return Some("its result has no new work");
    }
    None
}

fn pull_request_fact(conn: &Connection, run_id: i64) -> Option<PullRequestFact> {
    let pr = pull_request_merge_for_run(conn, run_id).ok()??;
    Some(PullRequestFact {
        merged: pr.merged_at.is_some(),
        head_sha: Some(pr.head_sha),
        number: pr.number,
    })
}

fn landing_problem(
    conn: &Connection,
    evidence_root: &Path,
    item: &LandedItem,
    state_dir: Option<&Path>,
    deadline: Option<Instant>,
) -> Option<String> {
    if !still_current(conn, item) {
        return Some("its task has newer work".to_string());
    }
    if let Some(run_id) = item.run_id {
        if let Some(p) = result_problem(conn, run_id, &item.head) {
            return Some(p.to_string());
        }
    }
    let pr = item.run_id.and_then(|rid| pull_request_fact(conn, rid));
    let repo = Path::new(&item.repo);
    let proof = if item.completed {
        remote_landed_proof_with_deadline(
            conn,
            evidence_root,
            repo,
            Some(&item.head),
            pr.as_ref(),
            deadline,
        )
    } else {
        landed_proof_local(repo, Some(&item.head), pr.as_ref(), state_dir)
    };
    if let Some(why) = proof.why() {
        return Some(why.to_string());
    }
    let _ = state_dir;
    let git = |args: &[&str]| teardown_git(repo, args, None);
    match within(&git, &item.expect, &item.head) {
        None => return Some("git couldn't compare its commits".to_string()),
        Some(false) => {
            let target_proof = landed_proof_local(repo, Some(&item.expect), None, state_dir);
            if let Some(why) = target_proof.why() {
                return Some(why.to_string());
            }
        }
        Some(true) => {}
    }
    None
}

pub fn branch_tasks(conn: &Connection, branch: &str) -> Vec<i64> {
    let mut refs = HashSet::new();
    if let Ok(mut stmt) = conn.prepare("SELECT DISTINCT task_ref FROM run WHERE branch = ?1") {
        if let Ok(rows) = stmt.query_map([branch], |r| r.get::<_, i64>(0)) {
            for r in rows.flatten() {
                refs.insert(r);
            }
        }
    }
    for prefix in TASK_PREFIXES {
        if let Some(task_id) = branch.strip_prefix(prefix) {
            if let Some(id) = lookup_ref_id(conn, task_id) {
                refs.insert(id);
            }
        }
    }
    let mut out: Vec<i64> = refs.into_iter().collect();
    out.sort_unstable();
    out
}

fn branch_user(
    conn: &Connection,
    statuses: &TaskStatuses,
    name: &str,
) -> Option<(String, Option<String>)> {
    let mut found = statuses
        .by_branch
        .get(name)
        .map(|s| (s.task_id.clone(), s.keep.clone()));
    for prefix in TASK_PREFIXES {
        if let Some(tid) = name.strip_prefix(prefix) {
            if let Some(ref_id) = lookup_ref_id(conn, tid) {
                if let Some(st) = statuses.by_ref.get(&ref_id) {
                    if found.is_none() || (found.as_ref().unwrap().1.is_none() && st.keep.is_some())
                    {
                        found = Some((st.task_id.clone(), st.keep.clone()));
                    }
                }
            }
        }
    }
    found
}

fn why_words_short(why: &str) -> &str {
    match why {
        "in use" => "in use",
        "task not finished" => "its task isn't finished",
        "waiting for review" => "its result is waiting for review",
        "release candidate" => "the deployed release candidate",
        "has changes" => "has changes",
        "has commits" => "has commits on no branch",
        "not on its branch" => "isn't on its task's branch",
        "unreadable" => "git couldn't read it",
        "git refused" => "git wouldn't remove it",
        "not due yet" => "not due yet",
        "cleanup is off" => "automatic cleanup is off",
        "no task" => "no task owns it",
        other => other,
    }
}

fn branch_use_problem(conn: &Connection, item: &LandedItem, now_ms: i64) -> Option<String> {
    if !still_current(conn, item) {
        return Some("its task has newer work".to_string());
    }
    if let Ok(wts) = list_worktrees_conn(conn) {
        if wts
            .iter()
            .any(|row| row.repo == item.repo && row.branch == item.target)
        {
            return Some("a recorded checkout uses it".to_string());
        }
    }
    let refs = branch_tasks(conn, &item.target);
    let now_iso = iso_from_ms(now_ms);
    for task_ref in refs {
        let live_claim: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM claim WHERE task_ref = ?1 AND released_at IS NULL AND expires_at > ?2 LIMIT 1",
                params![task_ref, now_iso],
                |r| r.get(0),
            )
            .optional()
            .ok()
            .flatten();
        if live_claim.is_some() {
            return Some("a live lease uses it".to_string());
        }
    }
    let open_run: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM run WHERE branch = ?1 AND finished_at IS NULL LIMIT 1",
            [&item.target],
            |r| r.get(0),
        )
        .optional()
        .ok()
        .flatten();
    if open_run.is_some() {
        return Some("an unfinished run uses it".to_string());
    }
    if let Ok(statuses) = task_statuses(conn, now_ms, None) {
        if let Some((tid, Some(keep))) = branch_user(conn, &statuses, &item.target) {
            return Some(format!("{tid} uses it ({})", why_words_short(&keep)));
        }
    }
    None
}

// ---- Durable + Scheduler + OS-Lock serialized branch deletion ---------------------------------

fn set_landing_hold_cursors_in_tx(
    tx: &Connection,
    task_refs: &[i64],
    pass_now_ms: i64,
) -> Result<i64, String> {
    // Always base expiry on the later of pass_now_ms and current wall clock so earlier pass work,
    // remote checks, and lock waits can NEVER cause the durable hold to expire before/at write.
    let base_ms = pass_now_ms.max(now_epoch_ms());
    let expires_ms = base_ms + effective_landing_hold_ttl_ms();
    if task_refs.is_empty() {
        return Ok(expires_ms);
    }
    let now_iso = iso_from_ms(base_ms);
    let val = json!({ "expiresMs": expires_ms }).to_string();
    for &tr in task_refs {
        let key = format!("landing_hold:{tr}");
        tx.execute(
            "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, val, now_iso],
        )
        .map_err(|e| format!("set landing_hold:{tr}: {e}"))?;
    }
    Ok(expires_ms)
}

#[cfg(test)]
fn set_landing_hold_cursors(
    conn: &mut Connection,
    task_refs: &[i64],
    pass_now_ms: i64,
) -> Result<i64, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("landing hold tx: {e}"))?;
    let expires_ms = set_landing_hold_cursors_in_tx(&tx, task_refs, pass_now_ms)?;
    tx.commit()
        .map_err(|e| format!("landing hold commit: {e}"))?;
    Ok(expires_ms)
}

fn clear_landing_hold_cursors(conn: &mut Connection, task_refs: &[i64]) {
    if task_refs.is_empty() {
        return;
    }
    if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
        for &tr in task_refs {
            let _ = tx.execute(
                "DELETE FROM housekeeping_cursor WHERE key = ?1",
                [format!("landing_hold:{tr}")],
            );
        }
        let _ = tx.commit();
    }
}

/// Perform the final serialized checks & `git update-ref --no-deref -d` under:
/// 1. `Scheduler::try_acquire_engine_landing_holds` (if daemon scheduler present)
/// 2. OS `CheckoutLock` on `realpath(repo)`
/// 3. Atomic `BEGIN IMMEDIATE` transaction that writes a FRESH durable
///    `housekeeping_cursor('landing_hold:<task_ref>')` (TTL starting NOW, >= wall clock + 60s)
///    AND verifies `branch_use_problem` in the same serialized transaction as `claim.ts`.
pub fn delete_branch_serialized_conn(
    conn: &mut Connection,
    home: &Path,
    item: &LandedItem,
    now_ms: i64,
    scheduler: Option<&Scheduler>,
    state_dir: Option<&Path>,
) -> BranchDeletionResult {
    let repo_path = Path::new(&item.repo);
    let Ok(real_repo) = fs::canonicalize(repo_path) else {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("the project couldn't be found".to_string()),
        };
    };
    let task_refs = branch_tasks(conn, &item.target);

    // Layer 1: Scheduler landing hold (refuses if any task_ref is pending dispatch right now).
    if let Some(sched) = scheduler {
        if !task_refs.is_empty() && !sched.try_acquire_engine_landing_holds(&task_refs) {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("a claim is in progress".to_string()),
            };
        }
    }

    struct SchedHoldGuard<'a> {
        sched: Option<&'a Scheduler>,
        refs: Vec<i64>,
    }
    impl Drop for SchedHoldGuard<'_> {
        fn drop(&mut self) {
            if let Some(s) = self.sched {
                if !self.refs.is_empty() {
                    s.release_engine_landing_holds(&self.refs);
                }
            }
        }
    }
    let _sched_guard = SchedHoldGuard {
        sched: scheduler,
        refs: task_refs.clone(),
    };

    // Layer 2: OS CheckoutLock on realpath(repo) (shared with worktree add/lease).
    let real_home = fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    let _lock = match CheckoutLock::acquire(&real_home, &real_repo.to_string_lossy(), 10_000) {
        Ok(l) => l,
        Err(err) => {
            let busy = matches!(err, crate::git_view::CheckoutLockError::Busy);
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some(if busy {
                    "the project is busy".to_string()
                } else {
                    "the project's lock couldn't be taken".to_string()
                }),
            };
        }
    };

    // Check worktree checkout list under Scheduler hold + CheckoutLock BEFORE taking the durable SQLite hold,
    // so git worktree listing never consumes any of the durable hold's TTL.
    let Some(out) = checked_out_in_home(repo_path, state_dir, &real_home) else {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("git couldn't read it".to_string()),
        };
    };
    if let Some(where_at) = out.get(&item.target) {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(format!("it is checked out at {where_at}")),
        };
    }

    // Layer 3: Atomically verify `branch_use_problem` AND publish a fresh durable `landing_hold:<task_ref>`
    // in ONE `BEGIN IMMEDIATE` transaction (strictly serialized against `claim.ts`'s `BEGIN IMMEDIATE`!).
    let expires_ms = {
        let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) else {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("the database was busy".to_string()),
            };
        };
        if let Some(use_prob) = branch_use_problem(&tx, item, now_ms) {
            drop(tx);
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some(use_prob),
            };
        }
        let Ok(exp) = set_landing_hold_cursors_in_tx(&tx, &task_refs, now_ms) else {
            drop(tx);
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("the database was busy".to_string()),
            };
        };
        if tx.commit().is_err() {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("the database was busy".to_string()),
            };
        }
        exp
    };

    let result = (|| -> BranchDeletionResult {
        // Bound Git view preparation + config audit AND re-check the durable hold IMMEDIATELY
        // before spawning `git update-ref --no-deref -d` so a slow preflight can never consume
        // the hold before ref deletion starts.
        let update_timeout_ms = effective_update_ref_timeout_ms();
        let safety_margin_ms = LANDING_HOLD_SAFETY_MARGIN_MS.min((update_timeout_ms / 4) as i64);
        let preflight_budget_ms =
            expires_ms - now_epoch_ms() - (update_timeout_ms as i64) - safety_margin_ms;
        if !task_refs.is_empty() && preflight_budget_ms <= 0 {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("the landing hold expired before ref deletion".to_string()),
            };
        }
        let preflight_timeout_ms = if task_refs.is_empty() {
            update_timeout_ms
        } else {
            (preflight_budget_ms as u64).min(effective_landing_hold_ttl_ms().max(1) as u64)
        };
        let hold_expired = AtomicBool::new(false);
        let before_exec = || -> Result<(), String> {
            if !task_refs.is_empty()
                && now_epoch_ms() + (update_timeout_ms as i64) + safety_margin_ms >= expires_ms
            {
                hold_expired.store(true, Ordering::Release);
                return Err("the landing hold expired before ref deletion".to_string());
            }
            Ok(())
        };
        let r = format!("refs/heads/{}", item.target);
        let gone = run_teardown_git_checked(
            repo_path,
            &["update-ref", "--no-deref", "-d", &r, &item.expect],
            None,
            &real_home,
            Some("landed cleanup"),
            update_timeout_ms,
            preflight_timeout_ms,
            Some(&before_exec),
        );
        if hold_expired.load(Ordering::Acquire) {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("the landing hold expired before ref deletion".to_string()),
            };
        }
        if gone.code == 0 {
            return BranchDeletionResult {
                outcome: "removed".to_string(),
                why: None,
            };
        }
        let git = |args: &[&str]| {
            teardown_git_in_home_with_timeout(repo_path, args, None, &real_home, update_timeout_ms)
        };
        if matches!(commit_of(&git, &r), Ok(None)) {
            BranchDeletionResult {
                outcome: "already gone".to_string(),
                why: None,
            }
        } else {
            BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git refused".to_string()),
            }
        }
    })();

    clear_landing_hold_cursors(conn, &task_refs);
    result
}

fn remove_landed_checkout(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    evidence_root: &Path,
    item: &LandedItem,
    now_ms: i64,
    state_dir: Option<&Path>,
    deadline: Option<Instant>,
) -> BranchDeletionResult {
    let row = match list_worktrees_conn(conn)
        .ok()
        .and_then(|rows| rows.into_iter().find(|r| r.path == item.target))
    {
        Some(r) => r,
        None => {
            return BranchDeletionResult {
                outcome: "already gone".to_string(),
                why: None,
            }
        }
    };
    if row.repo != item.repo || !allowed_branch(conn, item, &row.branch) {
        return BranchDeletionResult {
            outcome: "kept".to_string(),
            why: Some("it isn't a task build or plan branch".to_string()),
        };
    }
    let repo_path = Path::new(&item.repo);
    if item.task_id.is_none() {
        if let Err(why) = branch_birth(repo_path, &row.branch, state_dir) {
            return BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some(why),
            };
        }
    }
    match is_default_branch(repo_path, &row.branch, state_dir) {
        None => {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git couldn't read the project's default branch".to_string()),
            }
        }
        Some(true) => {
            return BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some("it is the project's default branch".to_string()),
            }
        }
        Some(false) => {}
    }
    if row.released_at.is_none() || row.runner.is_some() {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("in use".to_string()),
        };
    }
    if !Path::new(&row.path).exists() {
        if let (Some(ref rel), Ok(tx)) = (
            &row.released_at,
            conn.transaction_with_behavior(TransactionBehavior::Immediate),
        ) {
            let _ = tx.execute(
                "DELETE FROM worktree WHERE path = ?1 AND runner IS NULL AND released_at = ?2",
                params![row.path, rel],
            );
            let _ = tx.commit();
        }
        return BranchDeletionResult {
            outcome: "already gone".to_string(),
            why: None,
        };
    }
    let wt_path = Path::new(&row.path);
    let actual = teardown_git(
        wt_path,
        &["symbolic-ref", "--quiet", "HEAD"],
        Some(repo_path),
    );
    if let Some(why) = actual.refusal() {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(why.to_string()),
        };
    }
    if actual.code != 0 || actual.stdout.trim() != format!("refs/heads/{}", row.branch) {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("its checked-out branch changed".to_string()),
        };
    }
    let wt_git = |args: &[&str]| teardown_git(wt_path, args, Some(repo_path));
    let head = match commit_of(&wt_git, "HEAD") {
        Ok(Some(h)) => h,
        _ => {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git couldn't read it".to_string()),
            }
        }
    };
    let repo_git = |args: &[&str]| teardown_git(repo_path, args, None);
    match within(&repo_git, &head, &item.expect) {
        None => {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git couldn't read it".to_string()),
            }
        }
        Some(false) => {
            return BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some("it has commits that didn't land".to_string()),
            }
        }
        Some(true) => {}
    }

    let Ok(statuses) = task_statuses(conn, now_ms, None) else {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("the database was busy".to_string()),
        };
    };
    let (first_why, _, _) = kept_for(pool, &row, &statuses, now_ms, "manual");
    if let Some(w) = first_why {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(why_words_short(&w).to_string()),
        };
    }

    let mut hold_reason: Option<String> = None;
    let outcome = pool.remove_clean_if_still_clean(
        &row,
        |fresh: &WorktreeRow| {
            hold_reason = landing_problem(conn, evidence_root, item, state_dir, deadline);
            if hold_reason.is_some() {
                return false;
            }
            let Ok(st) = task_statuses(conn, now_ms, None) else {
                return false;
            };
            fresh.repo == item.repo
                && fresh.branch == row.branch
                && fresh.released_at == row.released_at
                && allowed_branch(conn, item, &fresh.branch)
                && kept_for(pool, fresh, &st, now_ms, "manual").0.is_none()
        },
        None::<fn(&WorktreeRow) -> &'static str>,
    );
    match outcome {
        RemoveCleanOutcome::Removed => BranchDeletionResult {
            outcome: "removed".to_string(),
            why: None,
        },
        RemoveCleanOutcome::Kept(why) => BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(hold_reason.unwrap_or_else(|| why_words_short(why).to_string())),
        },
        RemoveCleanOutcome::Skipped => BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(hold_reason.unwrap_or_else(|| "in use".to_string())),
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn delete_branch_full(
    conn: &mut Connection,
    home: &Path,
    evidence_root: &Path,
    item: &LandedItem,
    now_ms: i64,
    scheduler: Option<&Scheduler>,
    state_dir: Option<&Path>,
    deadline: Option<Instant>,
) -> BranchDeletionResult {
    if !allowed_branch(conn, item, &item.target) {
        return BranchDeletionResult {
            outcome: "kept".to_string(),
            why: Some("it isn't a task build or plan branch".to_string()),
        };
    }
    let repo_path = Path::new(&item.repo);
    let r = format!("refs/heads/{}", item.target);
    let repo_git = |args: &[&str]| teardown_git(repo_path, args, None);
    match commit_of(&repo_git, &r) {
        Ok(None) => {
            return BranchDeletionResult {
                outcome: "already gone".to_string(),
                why: None,
            }
        }
        Err(()) => {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git couldn't read it".to_string()),
            }
        }
        Ok(Some(tip)) if tip != item.expect => {
            return BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some("it moved since".to_string()),
            }
        }
        Ok(Some(_)) => {}
    }
    if let Err(why) = branch_birth(repo_path, &item.target, state_dir) {
        return BranchDeletionResult {
            outcome: "kept".to_string(),
            why: Some(why),
        };
    }
    match is_default_branch(repo_path, &item.target, state_dir) {
        None => {
            return BranchDeletionResult {
                outcome: "waits".to_string(),
                why: Some("git couldn't read the project's default branch".to_string()),
            }
        }
        Some(true) => {
            return BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some("it is the project's default branch".to_string()),
            }
        }
        Some(false) => {}
    }
    let Some(first_out) = checked_out(repo_path, state_dir) else {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some("git couldn't read it".to_string()),
        };
    };
    if let Some(at) = first_out.get(&item.target) {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(format!("it is checked out at {at}")),
        };
    }
    if let Some(hold) = landing_problem(conn, evidence_root, item, state_dir, deadline) {
        return BranchDeletionResult {
            outcome: "waits".to_string(),
            why: Some(hold),
        };
    }
    delete_branch_serialized_conn(conn, home, item, now_ms, scheduler, state_dir)
}

fn settle_cleanup_in_tx(conn: &Connection, cleanup: i64, at_iso: &str) -> Result<(), String> {
    let mut stmt = conn
        .prepare(
            "SELECT state, COUNT(*) FROM landed_cleanup_item WHERE cleanup = ?1 GROUP BY state",
        )
        .map_err(|e| format!("settle count prep: {e}"))?;
    let mut counts: HashMap<String, i64> = HashMap::new();
    let rows = stmt
        .query_map([cleanup], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|e| format!("settle count query: {e}"))?;
    for row in rows.flatten() {
        counts.insert(row.0, row.1);
    }
    if counts.get("pending").copied().unwrap_or(0) > 0 {
        return Ok(());
    }
    let row: Option<(String, Option<String>, String, String)> = conn
        .query_row(
            "SELECT repo, task_id, actor, reason FROM landed_cleanup WHERE id = ?1 AND finished_at IS NULL",
            [cleanup],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("settle select: {e}"))?;
    let Some((repo, task_id, actor, reason)) = row else {
        return Ok(());
    };
    conn.execute(
        "UPDATE landed_cleanup SET finished_at = ?1 WHERE id = ?2",
        params![at_iso, cleanup],
    )
    .map_err(|e| format!("settle update: {e}"))?;
    let done = counts.get("done").copied().unwrap_or(0);
    let kept = counts.get("kept").copied().unwrap_or(0);
    let outcome = if kept > 0 { "partial" } else { "removed" };
    let source = if actor == LANDED_ACTOR {
        "work"
    } else {
        "request"
    };
    let detail = if kept > 0 {
        format!("{reason}: {done} removed, {kept} kept")
    } else {
        format!("{reason}: {done} removed")
    };
    conn.execute(
        "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8)",
        params![at_iso, actor, repo, task_id, LANDED_CLEANED_ACTION, outcome, source, detail],
    )
    .map_err(|e| format!("settle ledger: {e}"))?;
    Ok(())
}

pub fn add_landed_items_in_tx(
    conn: &Connection,
    cleanup: i64,
    repo: &str,
    targets: &[LandedTarget],
    at_iso: &str,
) -> Result<(), String> {
    let mut sorted = targets.to_vec();
    sorted.sort_by_key(|t| if t.kind == "checkout" { 0 } else { 1 });
    let mut earlier: HashSet<i64> = HashSet::new();
    for one in &sorted {
        let held: Option<(i64, i64)> = conn
            .query_row(
                "SELECT id, cleanup FROM landed_cleanup_item WHERE kind = ?1 AND repo = ?2 AND target = ?3 AND state = 'pending'",
                params![one.kind, repo, one.target],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| format!("add_items select: {e}"))?;
        if let Some((held_id, held_cleanup)) = held {
            if held_cleanup == cleanup {
                continue;
            }
            conn.execute(
                "UPDATE landed_cleanup_item SET state = 'kept', why = 'a later clean-up took it over', done_at = ?1 WHERE id = ?2",
                params![at_iso, held_id],
            )
            .map_err(|e| format!("add_items handover: {e}"))?;
            earlier.insert(held_cleanup);
        }
        conn.execute(
            "INSERT INTO landed_cleanup_item (cleanup, kind, repo, target, expect) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![cleanup, one.kind, repo, one.target, one.expect],
        )
        .map_err(|e| format!("add_items insert: {e}"))?;
    }
    for e in earlier {
        settle_cleanup_in_tx(conn, e, at_iso)?;
    }
    settle_cleanup_in_tx(conn, cleanup, at_iso)?;
    Ok(())
}

pub fn record_branch_intent_conn(
    conn: &mut Connection,
    branch: &LandedBranch,
    now_ms: i64,
    actor: &str,
) -> Result<i64, String> {
    let at_iso = iso_from_ms(now_ms);
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("record_branch_intent tx: {e}"))?;
    tx.execute(
        "INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at) \
         VALUES (?1, NULL, NULL, NULL, ?2, ?3, ?4, 0, ?5, ?6)",
        params![branch.repo, branch.oid, branch.how, branch.reason, actor, at_iso],
    )
    .map_err(|e| format!("record_branch_intent insert: {e}"))?;
    let id = tx.last_insert_rowid();
    let mut targets = Vec::new();
    if let Some(ref co) = branch.checkout {
        targets.push(LandedTarget {
            kind: "checkout".to_string(),
            target: co.clone(),
            expect: branch.oid.clone(),
        });
    }
    targets.push(LandedTarget {
        kind: "branch".to_string(),
        target: branch.branch.clone(),
        expect: branch.oid.clone(),
    });
    add_landed_items_in_tx(&tx, id, &branch.repo, &targets, &at_iso)?;
    tx.commit()
        .map_err(|e| format!("record_branch_intent commit: {e}"))?;
    Ok(id)
}

fn resume_cursor_key(repo: Option<&str>, only: Option<&HashSet<i64>>) -> String {
    let only_part = match only {
        None => String::new(),
        Some(set) => {
            let mut v: Vec<i64> = set.iter().copied().collect();
            v.sort_unstable();
            v.iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>()
                .join(",")
        }
    };
    format!("landed-resume:{}\0{only_part}", repo.unwrap_or(""))
}

fn item_order(a: &LandedItem, b: &ResumeCursor) -> std::cmp::Ordering {
    a.cleanup
        .cmp(&b.cleanup)
        .then_with(|| {
            let ka = if a.kind == "branch" { 1 } else { 0 };
            let kb = if b.kind == "branch" { 1 } else { 0 };
            ka.cmp(&kb)
        })
        .then_with(|| a.id.cmp(&b.id))
}

fn load_resume_cursor(conn: &Connection, key: &str) -> Option<ResumeCursor> {
    let raw: String = conn
        .query_row(
            "SELECT value FROM housekeeping_cursor WHERE key = ?1",
            [key],
            |r| r.get(0),
        )
        .optional()
        .ok()??;
    serde_json::from_str(&raw).ok()
}

fn save_resume_cursor(
    conn: &mut Connection,
    key: &str,
    cursor: Option<&ResumeCursor>,
    now_iso: &str,
) {
    if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
        match cursor {
            Some(c) => {
                if let Ok(val) = serde_json::to_string(c) {
                    let _ = tx.execute(
                        "INSERT INTO housekeeping_cursor (key, value, updated_at) VALUES (?1, ?2, ?3) \
                         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                        params![key, val, now_iso],
                    );
                }
            }
            None => {
                let _ = tx.execute("DELETE FROM housekeeping_cursor WHERE key = ?1", [key]);
            }
        }
        let _ = tx.commit();
    }
}

/// Finish pending landed-cleanup items in order (checkouts before branches), persisting the
/// resume cursor in `housekeeping_cursor` across budgeted passes and restarts.
#[allow(clippy::too_many_arguments)]
pub fn finish_landed_conn(
    conn: &mut Connection,
    pool: &PoolContext<'_>,
    home: &Path,
    evidence_root: &Path,
    now_ms: i64,
    repo: Option<&str>,
    limit: Option<usize>,
    only: Option<&HashSet<i64>>,
    budget_ms: Option<u64>,
    scheduler: Option<&Scheduler>,
    state_dir: Option<&Path>,
) -> Result<Vec<LandedStep>, String> {
    let listed: Vec<LandedItem> = {
        let mut stmt = conn
            .prepare(
                "SELECT i.id, i.cleanup, i.kind, i.repo, i.target, i.expect, i.why, \
                        c.task_id, c.run_id, c.head, c.reason, c.actor, c.completed \
                 FROM landed_cleanup_item i JOIN landed_cleanup c ON c.id = i.cleanup \
                 WHERE i.state = 'pending' AND (?1 IS NULL OR i.repo = ?1) \
                 ORDER BY i.cleanup, i.kind = 'branch', i.id",
            )
            .map_err(|e| format!("finish_landed select prep: {e}"))?;
        let rows = stmt
            .query_map([repo], |r| {
                Ok(LandedItem {
                    id: r.get(0)?,
                    cleanup: r.get(1)?,
                    kind: r.get(2)?,
                    repo: r.get(3)?,
                    target: r.get(4)?,
                    expect: r.get(5)?,
                    why: r.get(6)?,
                    task_id: r.get(7)?,
                    run_id: r.get(8)?,
                    head: r.get(9)?,
                    reason: r.get(10)?,
                    actor: r.get(11)?,
                    completed: r.get::<_, i64>(12)? == 1,
                })
            })
            .map_err(|e| format!("finish_landed query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("finish_landed collect: {e}"))?;
        rows.into_iter()
            .filter(|i| only.is_none_or(|s| s.contains(&i.cleanup)))
            .collect()
    };

    let cursor_key = resume_cursor_key(repo, only);
    let items: Vec<LandedItem> = if budget_ms.is_some() {
        if let Some(cur) = load_resume_cursor(conn, &cursor_key) {
            if let Some(pos) = listed.iter().position(|it| item_order(it, &cur).is_gt()) {
                let mut rotated = Vec::with_capacity(listed.len());
                rotated.extend_from_slice(&listed[pos..]);
                rotated.extend_from_slice(&listed[..pos]);
                rotated
            } else {
                listed
            }
        } else {
            listed
        }
    } else {
        listed
    };

    let started = Instant::now();
    let pass_deadline = budget_ms.map(|b| started + Duration::from_millis(b));
    let mut steps = Vec::new();
    let mut touched: HashSet<i64> = HashSet::new();
    let mut settled = 0usize;
    let mut ran_out = false;
    let mut last_cursor: Option<ResumeCursor> = None;

    for item in &items {
        if limit.is_some_and(|l| settled >= l) {
            break;
        }
        if budget_ms.is_some_and(|b| started.elapsed().as_millis() as u64 >= b) {
            ran_out = true;
            break;
        }
        if budget_ms.is_some() {
            last_cursor = Some(ResumeCursor {
                cleanup: item.cleanup,
                kind: item.kind.clone(),
                id: item.id,
            });
        }

        let step_now_iso = iso_from_ms(now_ms);
        let outcome = if !still_current(conn, item) {
            BranchDeletionResult {
                outcome: "kept".to_string(),
                why: Some("its task has newer work".to_string()),
            }
        } else if Path::new(&item.repo).exists() {
            let probe = teardown_git(Path::new(&item.repo), &["rev-parse", "--git-dir"], None);
            if let Some(why) = probe.refusal() {
                BranchDeletionResult {
                    outcome: "waits".to_string(),
                    why: Some(why.to_string()),
                }
            } else if item.kind == "checkout" {
                remove_landed_checkout(
                    conn,
                    pool,
                    evidence_root,
                    item,
                    now_ms,
                    state_dir,
                    pass_deadline,
                )
            } else if !allowed_branch(conn, item, &item.target) {
                BranchDeletionResult {
                    outcome: "kept".to_string(),
                    why: Some("it isn't a task build or plan branch".to_string()),
                }
            } else {
                let checkout_pending: Option<i64> = conn
                    .query_row(
                        "SELECT 1 FROM landed_cleanup_item WHERE cleanup = ?1 AND kind = 'checkout' AND state = 'pending' LIMIT 1",
                        [item.cleanup],
                        |r| r.get(0),
                    )
                    .optional()
                    .ok()
                    .flatten();
                if checkout_pending.is_some() {
                    BranchDeletionResult {
                        outcome: "waits".to_string(),
                        why: Some("its checkout goes first".to_string()),
                    }
                } else {
                    delete_branch_full(
                        conn,
                        home,
                        evidence_root,
                        item,
                        now_ms,
                        scheduler,
                        state_dir,
                        pass_deadline,
                    )
                }
            }
        } else if item.kind == "checkout" {
            remove_landed_checkout(
                conn,
                pool,
                evidence_root,
                item,
                now_ms,
                state_dir,
                pass_deadline,
            )
        } else {
            delete_branch_full(
                conn,
                home,
                evidence_root,
                item,
                now_ms,
                scheduler,
                state_dir,
                pass_deadline,
            )
        };

        let source = if item.actor == LANDED_ACTOR {
            "work"
        } else {
            "request"
        };
        if outcome.outcome == "removed" {
            let (action, detail) = if item.kind == "checkout" {
                let base = Path::new(&item.target)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&item.target);
                (
                    "checkout removed",
                    format!("{base}: its work landed ({})", item.reason),
                )
            } else {
                (
                    "branch deleted",
                    format!(
                        "{} at {}: its work landed ({})",
                        item.target,
                        &item.expect[..item.expect.len().min(12)],
                        item.reason
                    ),
                )
            };
            if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
                let _ = tx.execute(
                    "INSERT INTO action_ledger (at, actor, repo, task_id, run_id, action, outcome, source, detail) \
                     VALUES (?1, ?2, ?3, ?4, NULL, ?5, 'removed', ?6, ?7)",
                    params![step_now_iso, item.actor, item.repo, item.task_id, action, source, detail],
                );
                let _ = tx.commit();
            }
        }

        let new_state = match outcome.outcome.as_str() {
            "waits" => "pending",
            "kept" => "kept",
            _ => "done",
        };
        if !(new_state == "pending" && outcome.why == item.why) {
            if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
                let done_at = if new_state == "pending" {
                    None
                } else {
                    Some(step_now_iso.as_str())
                };
                let _ = tx.execute(
                    "UPDATE landed_cleanup_item SET state = ?1, why = ?2, done_at = ?3 WHERE id = ?4 AND state = 'pending'",
                    params![new_state, outcome.why, done_at, item.id],
                );
                let _ = tx.commit();
            }
            if new_state != "pending" {
                touched.insert(item.cleanup);
            }
        }
        if outcome.outcome != "waits" {
            settled += 1;
        }
        steps.push(LandedStep {
            kind: item.kind.clone(),
            repo: item.repo.clone(),
            target: item.target.clone(),
            task_id: item.task_id.clone(),
            outcome: outcome.outcome,
            why: outcome.why,
        });
    }

    if budget_ms.is_some() {
        let now_iso = iso_from_ms(now_epoch_ms());
        if ran_out {
            save_resume_cursor(conn, &cursor_key, last_cursor.as_ref(), &now_iso);
        } else {
            save_resume_cursor(conn, &cursor_key, None, &now_iso);
        }
    }

    let settle_iso = iso_from_ms(now_ms);
    for cleanup_id in touched {
        if let Ok(tx) = conn.transaction_with_behavior(TransactionBehavior::Immediate) {
            let _ = settle_cleanup_in_tx(&tx, cleanup_id, &settle_iso);
            let _ = tx.commit();
        }
    }

    Ok(steps)
}

pub fn has_landed_backlog_conn(conn: &Connection, repo: &str) -> Result<bool, String> {
    let pending: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM landed_cleanup_item WHERE repo = ?1 AND state = 'pending' LIMIT 1",
            [repo],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("has_landed_backlog pending: {e}"))?;
    if pending.is_some() {
        return Ok(true);
    }
    let settled: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM task_ref r JOIN task t ON t.id = r.external_id AND r.backend = 'built-in' \
             JOIN run res ON res.id = (SELECT MAX(x.id) FROM run x WHERE x.task_ref = r.id AND x.finished_at IS NOT NULL AND x.role IN ('builder','scout')) \
             WHERE r.repo = ?1 AND t.state = 'done' AND res.role = 'builder' \
               AND NOT EXISTS (SELECT 1 FROM task_ref c WHERE c.backend = r.backend AND c.revision_of = r.external_id AND c.repo IS r.repo) \
               AND NOT EXISTS (SELECT 1 FROM landed_cleanup lc WHERE lc.run_id = res.id) \
             LIMIT 1",
            [repo],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| format!("has_landed_backlog settled: {e}"))?;
    Ok(settled.is_some())
}

pub fn landed_summary_conn(conn: &Connection) -> Result<LandedSummary, String> {
    let count = |sql: &str| -> i64 { conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap_or(0) };
    let mut stmt = conn
        .prepare("SELECT target, why FROM landed_cleanup_item WHERE state = 'pending' ORDER BY id LIMIT 50")
        .map_err(|e| format!("landed_summary waiting: {e}"))?;
    let waiting = stmt
        .query_map([], |r| {
            Ok(LandedSummaryWaiting {
                target: r.get(0)?,
                why: r.get(1)?,
            })
        })
        .map_err(|e| format!("landed_summary map: {e}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("landed_summary collect: {e}"))?;
    Ok(LandedSummary {
        completed: count("SELECT COUNT(*) FROM landed_cleanup WHERE completed = 1"),
        checkouts: count(
            "SELECT COUNT(*) FROM landed_cleanup_item WHERE kind = 'checkout' AND state = 'done'",
        ),
        branches: count(
            "SELECT COUNT(*) FROM landed_cleanup_item WHERE kind = 'branch' AND state = 'done'",
        ),
        waiting,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProvenResultScan {
    pub repo: String,
    pub task_id: String,
    pub run_id: i64,
    pub head: String,
    pub finished_at: String,
    pub completed: bool,
    pub how: String,
    pub reason: String,
    pub trusted: bool,
    pub targets: Vec<LandedTarget>,
    pub keeps: Vec<LandedKeep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LandedScanOutcome {
    pub proven: Vec<ProvenResultScan>,
    pub kept: Vec<LandedKeep>,
}

/// Perform the heavy Git + remote-main scan for `landedResults` off the Node loop,
/// returning proven-landed results with their targets/keeps so TS only runs `completionProblem`
/// on the rare result that actually landed.
pub fn scan_landed_results_conn(
    conn: &Connection,
    evidence_root: &Path,
    repo: &Path,
    before_iso: Option<&str>,
    limit: Option<usize>,
    state_dir: Option<&Path>,
) -> Result<LandedScanOutcome, String> {
    scan_landed_results_with_deadline(
        conn,
        evidence_root,
        repo,
        before_iso,
        limit,
        state_dir,
        None,
    )
}

pub fn scan_landed_results_with_deadline(
    conn: &Connection,
    evidence_root: &Path,
    repo: &Path,
    before_iso: Option<&str>,
    limit: Option<usize>,
    state_dir: Option<&Path>,
    deadline: Option<Instant>,
) -> Result<LandedScanOutcome, String> {
    let repo_str = repo.to_string_lossy().into_owned();
    let mut proven = Vec::new();
    let mut kept = Vec::new();
    if !repo.exists() {
        return Ok(LandedScanOutcome { proven, kept });
    }
    let (Some(branches), Some(in_use)) = (
        local_branches(repo, state_dir),
        checked_out(repo, state_dir),
    ) else {
        kept.push(LandedKeep {
            repo: repo_str.clone(),
            what: repo_str,
            why: "git couldn't read the project".to_string(),
        });
        return Ok(LandedScanOutcome { proven, kept });
    };
    let repo_git = |args: &[&str]| teardown_git(repo, args, None);
    let main_oid = commit_of(&repo_git, MAIN_REF).ok().flatten();
    let worktrees: Vec<WorktreeRow> = list_worktrees_conn(conn)?
        .into_iter()
        .filter(|w| w.repo == repo_str)
        .collect();

    struct SettledRow {
        id: String,
        run: i64,
        head: Option<String>,
        finished_at: String,
        completed: bool,
    }
    let settled: Vec<SettledRow> = {
        let mut stmt = conn
            .prepare(
                "SELECT r.external_id, res.id, res.head_revision, res.finished_at, \
                   EXISTS (SELECT 1 FROM action_ledger a WHERE a.run_id = res.id AND a.action = ?1 AND a.source = 'work') AS completed \
                 FROM task_ref r JOIN task t ON t.id = r.external_id AND r.backend = 'built-in' \
                 JOIN run res ON res.id = (SELECT MAX(x.id) FROM run x WHERE x.task_ref = r.id AND x.finished_at IS NOT NULL AND x.role IN ('builder','scout')) \
                 WHERE r.repo = ?2 AND t.state = 'done' AND res.role = 'builder' \
                   AND NOT EXISTS (SELECT 1 FROM task_ref c WHERE c.backend = r.backend AND c.revision_of = r.external_id AND c.repo IS r.repo) \
                   AND NOT EXISTS (SELECT 1 FROM landed_cleanup lc WHERE lc.run_id = res.id) \
                 ORDER BY res.id DESC",
            )
            .map_err(|e| format!("settled prep: {e}"))?;
        let rows = stmt
            .query_map(params![COMPLETION_ACTION, repo_str], |r| {
                Ok(SettledRow {
                    id: r.get(0)?,
                    run: r.get(1)?,
                    head: r.get(2)?,
                    finished_at: r.get(3)?,
                    completed: r.get::<_, i64>(4)? == 1,
                })
            })
            .map_err(|e| format!("settled query: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("settled collect: {e}"))?;
        rows
    };

    // Fetch remote main at most once per scan pass, lazily when needed.
    let mut remote_cache: Option<RemoteMainRead> = None;
    let mut looked = 0usize;

    for row in settled {
        if let Some(b) = before_iso {
            if row.finished_at.as_str() >= b {
                kept.push(LandedKeep {
                    repo: repo_str.clone(),
                    what: row.id,
                    why: "finished less than 7 days ago".to_string(),
                });
                continue;
            }
        }
        let Some(ref head) = row.head else {
            kept.push(LandedKeep {
                repo: repo_str.clone(),
                what: row.id,
                why: "its result couldn't be read".to_string(),
            });
            continue;
        };
        if let Some(prob) = result_problem(conn, row.run, head) {
            kept.push(LandedKeep {
                repo: repo_str.clone(),
                what: row.id,
                why: prob.to_string(),
            });
            continue;
        }
        let Some(fam) = task_family_versions(conn, &row.id) else {
            continue;
        };
        if fam.versions.last().map(String::as_str) != Some(row.id.as_str()) {
            continue;
        }
        let names = family_branches(&fam.versions);
        let checkouts: Vec<&WorktreeRow> = worktrees
            .iter()
            .filter(|w| names.iter().any(|n| n == &w.branch))
            .collect();
        let present: Vec<String> = names
            .iter()
            .filter(|n| branches.contains_key(n.as_str()))
            .cloned()
            .collect();
        if row.completed && present.is_empty() && checkouts.is_empty() {
            continue;
        }
        if limit.is_some_and(|l| looked >= l) {
            break;
        }
        looked += 1;

        let pr = pull_request_fact(conn, row.run);
        let proof = if row.completed {
            landed_proof_local(repo, Some(head), pr.as_ref(), state_dir)
        } else if let Some(m) = merged_proof(head, pr.as_ref()) {
            m
        } else {
            if remote_cache.is_none() {
                remote_cache = Some(read_remote_main_with_deadline(
                    conn,
                    evidence_root,
                    repo,
                    deadline,
                ));
            }
            match remote_cache.as_mut().unwrap() {
                RemoteMainRead::Err { why, .. } => LandedProof::not_proven(why.clone()),
                RemoteMainRead::Ok(handle) => {
                    if !handle.bring(repo, head) {
                        LandedProof::not_proven(
                            "its commit couldn't be compared with the remote main",
                        )
                    } else {
                        let main = handle.main.clone();
                        work_in(&|args| handle.git(args), head, &main, true)
                    }
                }
            }
        };

        let LandedProof::Proven {
            how,
            reason,
            trusted,
            ..
        } = proof
        else {
            kept.push(LandedKeep {
                repo: repo_str.clone(),
                what: row.id,
                why: proof.why().unwrap_or("not proven").to_string(),
            });
            continue;
        };

        let mut targets = Vec::new();
        let mut item_keeps = Vec::new();
        for co in &checkouts {
            targets.push(LandedTarget {
                kind: "checkout".to_string(),
                target: co.path.clone(),
                expect: head.clone(),
            });
        }
        let real_path =
            |p: &str| fs::canonicalize(p).unwrap_or_else(|_| resolve_lexical(Path::new(p)));
        for name in present {
            if let Err(why) = branch_birth(repo, &name, state_dir) {
                item_keeps.push(LandedKeep {
                    repo: repo_str.clone(),
                    what: name,
                    why,
                });
                continue;
            }
            let tip = branches[&name].clone();
            let inside = within(&repo_git, &tip, head) == Some(true)
                || main_oid
                    .as_deref()
                    .is_some_and(|m| within(&repo_git, &tip, m) == Some(true));
            let elsewhere = in_use.get(&name);
            if !inside {
                item_keeps.push(LandedKeep {
                    repo: repo_str.clone(),
                    what: name,
                    why: "it has commits that didn't land".to_string(),
                });
            } else if let Some(where_at) = elsewhere {
                let real_where = real_path(where_at);
                if !checkouts.iter().any(|c| real_path(&c.path) == real_where) {
                    item_keeps.push(LandedKeep {
                        repo: repo_str.clone(),
                        what: name,
                        why: format!("it is checked out at {where_at}"),
                    });
                } else {
                    targets.push(LandedTarget {
                        kind: "branch".to_string(),
                        target: name,
                        expect: tip,
                    });
                }
            } else {
                targets.push(LandedTarget {
                    kind: "branch".to_string(),
                    target: name,
                    expect: tip,
                });
            }
        }
        proven.push(ProvenResultScan {
            repo: repo_str.clone(),
            task_id: row.id,
            run_id: row.run,
            head: head.clone(),
            finished_at: row.finished_at,
            completed: row.completed,
            how,
            reason,
            trusted,
            targets,
            keeps: item_keeps,
        });
    }

    if let Some(RemoteMainRead::Ok(handle)) = remote_cache {
        handle.close();
    }

    Ok(LandedScanOutcome { proven, kept })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_url_validation_rejects_loopback_file_ext_and_allows_https_ssh() {
        assert!(remote_url_problem("https://github.com/owner/repo.git").is_none());
        assert!(remote_url_problem("ssh://git@github.com/owner/repo.git").is_none());
        assert!(remote_url_problem("git@github.com:owner/repo.git").is_none());

        assert!(remote_url_problem("http://github.com/owner/repo.git").is_some());
        assert!(remote_url_problem("file:///tmp/repo").is_some());
        assert!(remote_url_problem("ext::sh -c id").is_some());
        assert!(remote_url_problem("https://127.0.0.1/repo.git").is_some());
        assert!(remote_url_problem("https://0x7f.1/repo.git").is_some());
        assert!(remote_url_problem("https://localhost/repo.git").is_some());
        assert!(remote_url_problem("https://[::1]/repo.git").is_some());
        assert!(remote_url_problem("https://user:pass@github.com/a/b").is_some());
        assert!(remote_url_problem("https://github.com/a/b?q=1").is_some());
        assert!(remote_url_problem("-u/tmp/evil").is_some());
    }

    #[test]
    fn landing_hold_cursor_written_and_cleared() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);",
        )
        .unwrap();
        let now_ms = 1_700_000_000_000i64;
        set_landing_hold_cursors(&mut conn, &[11, 22], now_ms).unwrap();
        let val: String = conn
            .query_row(
                "SELECT value FROM housekeeping_cursor WHERE key = 'landing_hold:11'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(val.contains("expiresMs"));
        clear_landing_hold_cursors(&mut conn, &[11, 22]);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM housekeeping_cursor", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn landing_hold_stays_active_against_wall_clock_when_pass_timestamp_is_stale() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);",
        )
        .unwrap();
        // Simulate 45 seconds of earlier pass work, remote checks, and lock waits consuming pass `now_ms`.
        let stale_pass_now_ms = now_epoch_ms() - 45_000;
        set_landing_hold_cursors(&mut conn, &[42], stale_pass_now_ms).unwrap();
        let raw: String = conn
            .query_row(
                "SELECT value FROM housekeeping_cursor WHERE key = 'landing_hold:42'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let val: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let expires_ms = val["expiresMs"].as_i64().unwrap();
        let wall_now = now_epoch_ms();
        assert!(
            expires_ms > wall_now + 15_000,
            "durable landing hold expired before/at write! expires_ms={expires_ms}, wall_now={wall_now}"
        );
    }

    #[test]
    fn delete_branch_serialized_blocks_live_claim_and_succeeds_with_stale_pass_clock() {
        let dir = std::env::temp_dir().join(format!("tr-delbr-hold-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        let repo = dir.join("repo");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&repo).unwrap();
        let real_repo = fs::canonicalize(&repo).unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&real_repo)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .stdin(Stdio::null())
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-b", "main"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        fs::write(real_repo.join("a.txt"), "hi\n").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-m", "init"]);
        git(&["branch", "toolroll/t-landed"]);
        let sha = git(&["rev-parse", "refs/heads/toolroll/t-landed"]);

        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE task (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, revision_of TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, role TEXT NOT NULL, branch TEXT, finished_at TEXT);
             CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
             CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);",
        )
        .unwrap();
        let past_iso = iso_from_ms(now_epoch_ms() - 120_000);
        conn.execute(
            "INSERT INTO task (id, state, created_at) VALUES ('t-landed', 'done', ?1)",
            [&past_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id, repo) VALUES (9, 'built-in', 't-landed', ?1)",
            [real_repo.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO run (id, task_ref, role, branch, finished_at) VALUES (10, 9, 'builder', 'toolroll/t-landed', ?1)",
            [&past_iso],
        )
        .unwrap();
        let future_iso = iso_from_ms(now_epoch_ms() + 120_000);
        conn.execute(
            "INSERT INTO claim (lease_id, task_ref, released_at, expires_at) VALUES ('l1', 9, NULL, ?1)",
            [&future_iso],
        )
        .unwrap();

        let item = LandedItem {
            id: 1,
            cleanup: 1,
            kind: "branch".to_string(),
            repo: real_repo.to_string_lossy().into_owned(),
            target: "toolroll/t-landed".to_string(),
            expect: sha.clone(),
            task_id: Some("t-landed".to_string()),
            run_id: Some(10),
            head: sha,
            reason: "landed".to_string(),
            actor: "worker".to_string(),
            why: None,
            completed: true,
        };
        let stale_now_ms = now_epoch_ms() - 45_000;

        // 1. Live claim present -> MUST refuse and leave branch intact.
        let blocked =
            delete_branch_serialized_conn(&mut conn, &home, &item, stale_now_ms, None, None);
        assert_eq!(blocked.outcome, "waits");
        assert!(
            blocked.why.as_deref().unwrap_or("").contains("live lease"),
            "expected live lease refusal, got {blocked:?}"
        );
        assert!(!git(&["rev-parse", "--verify", "refs/heads/toolroll/t-landed"]).is_empty());

        // 2. Claim released -> stale pass timestamp must NOT falsely expire the durable hold; branch deletes cleanly.
        conn.execute(
            "UPDATE claim SET released_at = ?1 WHERE lease_id = 'l1'",
            [&future_iso],
        )
        .unwrap();
        let deleted =
            delete_branch_serialized_conn(&mut conn, &home, &item, stale_now_ms, None, None);
        assert_eq!(
            deleted.outcome, "removed",
            "expected removed, got {deleted:?}"
        );
        let leftover: i64 = conn
            .query_row("SELECT COUNT(*) FROM housekeeping_cursor", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            leftover, 0,
            "landing hold cursor must be cleared after ref deletion"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn private_git_has_deadline_and_does_not_hang_on_stalled_command() {
        let dir = std::env::temp_dir().join(format!("tr-privgit-stall-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("child.pid");
        let cmd_str = format!(
            "alias.stall=!sh -c 'sleep 30 & echo $! > {}; wait'",
            pid_file.display()
        );
        let args = vec!["-c".to_string(), cmd_str, "stall".to_string()];
        let started = Instant::now();
        let res = run_private_git_with_timeout(&dir, &args, 300);
        let elapsed = started.elapsed();
        assert!(
            res.timed_out,
            "stalled git command must report timed_out=true"
        );
        assert_eq!(res.code, 124);
        assert!(
            elapsed < Duration::from_secs(3),
            "stalled git command took too long: {elapsed:?}"
        );
        // Verify descendant `sleep 30` in the process group was also killed!
        if let Ok(pid_txt) = fs::read_to_string(&pid_file) {
            if let Ok(pid) = pid_txt.trim().parse::<libc::pid_t>() {
                std::thread::sleep(Duration::from_millis(50));
                let rc = unsafe { libc::kill(pid, 0) };
                assert_ne!(rc, 0, "descendant process {pid} must be killed on timeout");
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn private_git_deadline_covers_helper_holding_stdout_and_stderr_after_git_exits() {
        let dir = std::env::temp_dir().join(format!("tr-privgit-helper-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let pid_file = dir.join("helper.pid");
        // Direct git child exits 0 immediately, while its spawned `sleep 30` helper remains alive
        // in the same process group holding stdout and stderr pipes open.
        let cmd_str = format!(
            "alias.linger=!sh -c 'sleep 30 & echo $! > {}; exit 0'",
            pid_file.display()
        );
        let args = vec!["-c".to_string(), cmd_str, "linger".to_string()];
        let dir_c = dir.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let started = Instant::now();
        std::thread::spawn(move || {
            let res = run_private_git_with_timeout(&dir_c, &args, 300);
            let _ = tx.send(res);
        });
        let res = match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(r) => r,
            Err(_) => {
                if let Ok(pid_txt) = fs::read_to_string(&pid_file) {
                    if let Ok(pid) = pid_txt.trim().parse::<libc::pid_t>() {
                        unsafe {
                            libc::kill(pid, libc::SIGKILL);
                        }
                    }
                }
                let _ = fs::remove_dir_all(&dir);
                panic!("run_private_git_with_timeout stalled past deadline while helper held stdout/stderr open");
            }
        };
        let elapsed = started.elapsed();
        let helper_pid = fs::read_to_string(&pid_file)
            .ok()
            .and_then(|s| s.trim().parse::<libc::pid_t>().ok());
        assert!(
            res.timed_out,
            "git command whose helper held stdout/stderr past deadline must time out; got {res:?}"
        );
        assert_eq!(res.code, 124);
        assert!(
            elapsed < Duration::from_secs(2),
            "must return promptly at deadline, took {elapsed:?}"
        );
        let pid = helper_pid.expect("helper must have written its pid");
        // guard: bound ceiling for kernel reaping the SIGKILLed process-group member
        let reap_dl = Instant::now() + Duration::from_millis(500);
        let mut alive_rc = unsafe { libc::kill(pid, 0) };
        while alive_rc == 0 && Instant::now() < reap_dl {
            std::thread::sleep(Duration::from_millis(10));
            alive_rc = unsafe { libc::kill(pid, 0) };
        }
        if alive_rc == 0 {
            unsafe {
                libc::kill(pid, libc::SIGKILL);
            }
        }
        let _ = fs::remove_dir_all(&dir);
        assert_ne!(
            alive_rc, 0,
            "lingering git helper {pid} must be killed with process group"
        );
    }

    #[test]
    fn delete_branch_refuses_update_ref_when_slow_preflight_consumes_landing_hold() {
        let dir = std::env::temp_dir().join(format!("tr-delbr-preflight-{}", uuid::Uuid::new_v4()));
        let home = dir.join("home");
        let repo = dir.join("repo");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&repo).unwrap();
        let real_repo = fs::canonicalize(&repo).unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .args(args)
                .current_dir(&real_repo)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .stdin(Stdio::null())
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        git(&["init", "-b", "main"]);
        git(&["config", "user.email", "t@example.com"]);
        git(&["config", "user.name", "Test"]);
        fs::write(real_repo.join("a.txt"), "hi\n").unwrap();
        git(&["add", "a.txt"]);
        git(&["commit", "-m", "init"]);
        git(&["branch", "toolroll/t-slow-preflight"]);
        let sha = git(&["rev-parse", "refs/heads/toolroll/t-slow-preflight"]);

        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE task (id TEXT PRIMARY KEY, state TEXT NOT NULL, created_at TEXT NOT NULL);
             CREATE TABLE task_ref (id INTEGER PRIMARY KEY AUTOINCREMENT, backend TEXT NOT NULL, external_id TEXT NOT NULL, repo TEXT, revision_of TEXT);
             CREATE TABLE run (id INTEGER PRIMARY KEY AUTOINCREMENT, task_ref INTEGER NOT NULL, role TEXT NOT NULL, branch TEXT, finished_at TEXT);
             CREATE TABLE claim (lease_id TEXT PRIMARY KEY, task_ref INTEGER NOT NULL, released_at TEXT, expires_at TEXT NOT NULL);
             CREATE TABLE worktree (path TEXT PRIMARY KEY, repo TEXT NOT NULL, branch TEXT NOT NULL, runner TEXT, task_ref INTEGER, created_at TEXT NOT NULL, leased_at TEXT, released_at TEXT, verified INTEGER NOT NULL DEFAULT 1, lease_epoch TEXT, setup_digest TEXT);
             CREATE TABLE housekeeping_cursor (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);",
        )
        .unwrap();
        let past_iso = iso_from_ms(now_epoch_ms() - 120_000);
        conn.execute(
            "INSERT INTO task (id, state, created_at) VALUES ('t-slow-preflight', 'done', ?1)",
            [&past_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO task_ref (id, backend, external_id, repo) VALUES (17, 'built-in', 't-slow-preflight', ?1)",
            [real_repo.to_string_lossy().as_ref()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO run (id, task_ref, role, branch, finished_at) VALUES (18, 17, 'builder', 'toolroll/t-slow-preflight', ?1)",
            [&past_iso],
        )
        .unwrap();

        let item = LandedItem {
            id: 1,
            cleanup: 1,
            kind: "branch".to_string(),
            repo: real_repo.to_string_lossy().into_owned(),
            target: "toolroll/t-slow-preflight".to_string(),
            expect: sha.clone(),
            task_id: Some("t-slow-preflight".to_string()),
            run_id: Some(18),
            head: sha,
            reason: "landed".to_string(),
            actor: "worker".to_string(),
            why: None,
            completed: true,
        };

        struct Guard;
        impl Drop for Guard {
            fn drop(&mut self) {
                TEST_LANDING_HOLD_TTL_MS.with(|c| c.set(None));
                TEST_UPDATE_REF_TIMEOUT_MS.with(|c| c.set(None));
                crate::git_view::set_test_after_preflight_delay_ms(0);
            }
        }
        let _guard = Guard;
        // Hold TTL = 600ms, update-ref budget = 200ms, slow preflight consumes 500ms ->
        // only ~100ms (< 200ms update-ref window) remains when update-ref is about to start!
        TEST_LANDING_HOLD_TTL_MS.with(|c| c.set(Some(600)));
        TEST_UPDATE_REF_TIMEOUT_MS.with(|c| c.set(Some(200)));
        crate::git_view::set_test_after_preflight_delay_ms(500);

        let res =
            delete_branch_serialized_conn(&mut conn, &home, &item, now_epoch_ms(), None, None);
        assert_eq!(
            res.outcome, "waits",
            "slow preflight consuming landing hold must refuse update-ref, got {res:?}"
        );
        assert!(
            res.why
                .as_deref()
                .unwrap_or("")
                .contains("landing hold expired"),
            "expected landing hold expiration reason, got {res:?}"
        );
        let still_there = git(&[
            "rev-parse",
            "--verify",
            "refs/heads/toolroll/t-slow-preflight",
        ]);
        assert!(
            !still_there.is_empty(),
            "branch must NOT be deleted after slow preflight consumed the landing hold"
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
