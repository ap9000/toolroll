//! Native process liveness, start-time identity, and fail-closed proof-of-absence.
//!
//! Replaces `/bin/ps` and `lsof` subprocess polling (`src/process-identity.ts`,
//! `src/process-liveness.ts`, `src/runner-process.ts`, `src/run-closeout.ts`,
//! `src/stop-proof.ts`) with direct OS inspection:
//! - macOS: `libproc` (`proc_pidinfo(PROC_PIDTBSDINFO)` for exact `(tv_sec, tv_usec)` start time,
//!   `PROC_PIDVNODEPATHINFO` for cwd, `PROC_PIDTASKINFO` for RSS, `proc_listallpids` / `proc_listpgrppids`)
//!   and `sysctlbyname("kern.bootsessionuuid")` for boot identity.
//! - Linux: `/proc/<pid>/stat` (parsed strictly after the last `)`), `/proc/<pid>/cwd`,
//!   `/proc/<pid>/status` (`VmRSS`), and `/proc/sys/kernel/random/boot_id`.
//!
//! Security & fail-closed invariants:
//! - A recorded identity is compared ONLY against a fresh reading from the same provider.
//! - `pid <= 1`, `EPERM`, unknown formats, unreadable `/proc` or `libproc` failures, or missing
//!   records NEVER prove a process is gone.
//! - `provider_started_at IS NULL` alone NEVER proves absence; `prove_run_absent` requires all
//!   5 conditions from plan-v3 §2.6 to hold simultaneously.

use crate::guard::constant_time_eq;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Which provider minted a recorded process start identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum IdentityProvider {
    /// Linux native: `proc:<boot-uuid>:<start-ticks>` (field 22 of `/proc/<pid>/stat`).
    Proc,
    /// macOS native: `darwin:<boot-uuid>:<tv_sec>:<tv_usec>` (`kern.bootsessionuuid` + `proc_pidinfo`).
    DarwinLibproc,
    /// Legacy / cross-runtime UTC ISO second (`YYYY-MM-DDTHH:MM:SS.000Z` or raw `ps -o lstart=`).
    /// On macOS, verified natively via `proc_pidinfo(PROC_PIDTBSDINFO).pbi_start_tvsec` without
    /// spawning `/bin/ps`. On Linux, never mixed with `/proc` ticks.
    PsIso,
}

/// Result of `kill(pid, 0)` (or negative pgid) existence probing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProcessExistence {
    /// Process exists (`kill` returned 0 or `EPERM`).
    Present,
    /// Kernel confirmed no such process (`ESRCH`).
    Absent,
    /// Existence could not be determined (invalid PID, unexpected errno, unsupported platform).
    Unknown,
}

/// Whether the process currently holding `pid` matches a recorded start identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProcessMatch {
    /// Same PID and matching start identity from the same provider.
    Same,
    /// PID is held by a different process (PID reuse, start-time mismatch, or reboot).
    Other,
    /// Unknown format, unreadable provider, or permission denied (fail closed).
    Unknown,
}

/// Why a process was proven gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum GoneReason {
    /// Kernel returned `ESRCH` for the PID.
    NoSuchProcess,
    /// PID is now held by a process with a different start identity from the same provider.
    IdentityMismatch { recorded: String, observed: String },
}

/// Verdict of checking whether a recorded `(pid, started)` process is still alive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum ProcessLiveness {
    /// Process exists and matches its recorded start identity.
    Alive,
    /// Process is proven gone (`ESRCH` or verified PID reuse / start-time mismatch).
    ProvenGone { reason: GoneReason },
    /// Process existence or identity could not be verified (fail closed: treat as possibly alive).
    Unknown { reason: String },
}

impl ProcessLiveness {
    pub fn is_proven_gone(&self) -> bool {
        matches!(self, ProcessLiveness::ProvenGone { .. })
    }
}

/// Native metadata snapshot for one OS process.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub uid: Option<u32>,
    /// Start timestamp seconds since Unix epoch (macOS `pbi_start_tvsec`).
    pub start_sec: Option<u64>,
    /// Start timestamp microseconds component (macOS `pbi_start_tvusec`).
    pub start_usec: Option<u64>,
    /// Start time in clock ticks since boot (Linux `/proc/<pid>/stat` field 22).
    pub start_ticks: Option<u64>,
    pub comm: String,
    pub has_tty: bool,
    pub is_zombie: bool,
}

impl ProcessInfo {
    /// Exact start time in Unix milliseconds when wall-clock start seconds are available.
    pub fn born_at_ms(&self) -> Option<i64> {
        let sec = self.start_sec?;
        let usec = self.start_usec.unwrap_or(0);
        let ms = sec.checked_mul(1000)?.checked_add(usec / 1000)?;
        i64::try_from(ms).ok()
    }
}

/// Injectable OS process inspection boundary (real native implementation in production,
/// deterministic fake world in unit tests).
pub trait ProcessProbe: Send + Sync {
    fn exists(&self, pid: u32) -> ProcessExistence;
    fn pgid_exists(&self, pgid: u32) -> ProcessExistence;
    fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String>;
    fn inspect(&self, pid: u32) -> Option<ProcessInfo>;
    fn cwd(&self, pid: u32) -> Option<PathBuf>;
    fn boot_id(&self) -> Option<String>;
    fn census(&self) -> Result<Vec<ProcessInfo>, String>;
}

/// Parsed subset of Linux `/proc/<pid>/stat` fields after the last `)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcStatFields {
    pub comm: String,
    pub state: char,
    pub ppid: u32,
    pub pgid: u32,
    pub tty_nr: i64,
    pub start_ticks: u64,
}

/// Validate a lowercase or mixed-case RFC 4122 UUID (`8-4-4-4-12` hex digits) and normalize lowercase.
pub fn normalize_boot_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.len() != 36 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return None;
            }
        } else if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(trimmed.to_ascii_lowercase())
}

/// Check whether `s` is strictly `YYYY-MM-DDTHH:MM:SS.000Z` with a valid calendar date and time.
pub fn is_valid_iso_second(s: &str) -> bool {
    iso_second_to_unix_secs(s).is_some()
}

/// Parse `YYYY-MM-DDTHH:MM:SS.mmmZ` (exact UTC millisecond ISO format) to Unix milliseconds.
pub fn parse_iso_timestamp_ms(s: &str) -> Option<i64> {
    let bytes = s.as_bytes();
    if bytes.len() != 24 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b'.'
        || bytes[23] != b'Z'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u32 = s[11..13].parse().ok()?;
    let minute: u32 = s[14..16].parse().ok()?;
    let second: u32 = s[17..19].parse().ok()?;
    let millis: u32 = s[20..23].parse().ok()?;
    if !is_valid_ymd(year, month, day) || hour > 23 || minute > 59 || second > 59 || millis > 999 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days
        .checked_mul(86_400)?
        .checked_add(i64::from(hour) * 3_600)?
        .checked_add(i64::from(minute) * 60)?
        .checked_add(i64::from(second))?;
    secs.checked_mul(1_000)?.checked_add(i64::from(millis))
}

/// Parse `YYYY-MM-DDTHH:MM:SS.000Z` to Unix seconds.
pub fn iso_second_to_unix_secs(s: &str) -> Option<i64> {
    if !s.ends_with(".000Z") {
        return None;
    }
    let ms = parse_iso_timestamp_ms(s)?;
    Some(ms / 1_000)
}

/// Format Unix seconds as `YYYY-MM-DDTHH:MM:SS.000Z` (exact parity with `Date.toISOString()`
/// for whole seconds and `ps -o lstart=` in `TZ=UTC, LC_ALL=C`).
pub fn unix_secs_to_iso(secs: u64) -> Option<String> {
    let secs_i64 = i64::try_from(secs).ok()?;
    let days = secs_i64.div_euclid(86_400);
    let rem = secs_i64.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    if !(0..=9999).contains(&year) {
        return None;
    }
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z"
    ))
}

/// Format current wall clock as `YYYY-MM-DDTHH:MM:SS.mmmZ`.
pub fn now_iso_utc() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400) as u32;
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Parse `ps -o lstart=` (`LC_ALL=C`, `TZ=UTC`, e.g. `"Fri Oct  9 07:05:01 2026"`) to ISO second.
/// Rejects invalid calendar dates (e.g. Feb 30) and mismatched weekdays (exact parity with
/// `src/process-identity.ts` `lstartToIso`).
pub fn lstart_to_iso(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    let weekday = match parts[0] {
        "Sun" => 0,
        "Mon" => 1,
        "Tue" => 2,
        "Wed" => 3,
        "Thu" => 4,
        "Fri" => 5,
        "Sat" => 6,
        _ => return None,
    };
    let month: u32 = match parts[1] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    if parts[2].is_empty() || parts[2].len() > 2 || !parts[2].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let day: u32 = parts[2].parse().ok()?;
    let time_bytes = parts[3].as_bytes();
    if time_bytes.len() != 8 || time_bytes[2] != b':' || time_bytes[5] != b':' {
        return None;
    }
    let hour: u32 = parts[3][0..2].parse().ok()?;
    let minute: u32 = parts[3][3..5].parse().ok()?;
    let second: u32 = parts[3][6..8].parse().ok()?;
    if parts[4].len() != 4 || !parts[4].bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let year: i64 = parts[4].parse().ok()?;
    if !is_valid_ymd(year, month, day) || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    // 1970-01-01 was Thursday (weekday 4).
    let actual_weekday = (days + 4).rem_euclid(7);
    if actual_weekday != weekday {
        return None;
    }
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.000Z"
    ))
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn is_valid_ymd(year: i64, month: u32, day: u32) -> bool {
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => return false,
    };
    day <= max_day
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Howard Hinnant's days-to-civil algorithm (days since 1970-01-01).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Identify which provider created a recorded start identity string, or `None` for unknown formats.
pub fn parse_identity_provider(recorded: &str) -> Option<IdentityProvider> {
    if let Some(rest) = recorded.strip_prefix("proc:") {
        let (boot, ticks) = rest.split_once(':')?;
        if is_strict_lowercase_uuid(boot)
            && !ticks.is_empty()
            && ticks.len() <= 20
            && ticks.bytes().all(|b| b.is_ascii_digit())
            && ticks.parse::<u64>().is_ok()
        {
            return Some(IdentityProvider::Proc);
        }
        return None;
    }
    if let Some(rest) = recorded.strip_prefix("darwin:") {
        let mut parts = rest.split(':');
        let boot = parts.next()?;
        let sec = parts.next()?;
        let usec = parts.next()?;
        if parts.next().is_some() {
            return None;
        }
        if is_strict_lowercase_uuid(boot)
            && !sec.is_empty()
            && sec.len() <= 20
            && sec.bytes().all(|b| b.is_ascii_digit())
            && sec.parse::<u64>().is_ok()
            && !usec.is_empty()
            && usec.len() <= 7
            && usec.bytes().all(|b| b.is_ascii_digit())
            && usec.parse::<u64>().ok().is_some_and(|u| u < 1_000_000)
        {
            return Some(IdentityProvider::DarwinLibproc);
        }
        return None;
    }
    if is_valid_iso_second(recorded) || lstart_to_iso(recorded).is_some() {
        return Some(IdentityProvider::PsIso);
    }
    None
}

fn is_strict_lowercase_uuid(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    for (idx, b) in s.bytes().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return false;
            }
        } else if !(b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return false;
        }
    }
    true
}

/// Normalize a recorded identity for same-provider comparison (converts raw `ps -o lstart=`
/// strings into their canonical ISO second).
pub fn normalize_recorded_identity(recorded: &str) -> Option<(IdentityProvider, String)> {
    let provider = parse_identity_provider(recorded)?;
    let normalized = match provider {
        IdentityProvider::Proc | IdentityProvider::DarwinLibproc => recorded.to_string(),
        IdentityProvider::PsIso => {
            if is_valid_iso_second(recorded) {
                recorded.to_string()
            } else {
                lstart_to_iso(recorded)?
            }
        }
    };
    Some((provider, normalized))
}

/// Parse Linux `/proc/<pid>/stat` safely after the LAST `)` so process names containing spaces
/// or `)` cannot spoof `ppid`, `pgid`, or field 22 (`starttime` ticks).
///
/// Exact parity with `src/process-identity.ts` `procStatFields`.
pub fn parse_proc_stat(stat: &str) -> Option<ProcStatFields> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if open >= close {
        return None;
    }
    let comm = stat[open + 1..close].to_string();
    let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    // Fields start at field 3 (state = index 0); field 22 (starttime) is index 19.
    if fields.len() < 20 {
        return None;
    }
    let state_str = fields[0];
    if state_str.len() != 1 {
        return None;
    }
    let state = state_str.chars().next()?;
    if !state.is_ascii_alphabetic() {
        return None;
    }
    let ppid: u32 = fields[1].parse().ok()?;
    let pgid: u32 = fields[2].parse().ok()?;
    let tty_nr: i64 = fields[4].parse().ok()?;
    let ticks_str = fields[19];
    if ticks_str.is_empty()
        || ticks_str.len() > 20
        || !ticks_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start_ticks: u64 = ticks_str.parse().ok()?;
    Some(ProcStatFields {
        comm,
        state,
        ppid,
        pgid,
        tty_nr,
        start_ticks,
    })
}

/// Format a Linux `/proc` identity string from a normalized boot UUID and start ticks.
pub fn format_proc_identity(boot_id: &str, start_ticks: u64) -> Option<String> {
    let boot = normalize_boot_id(boot_id)?;
    Some(format!("proc:{boot}:{start_ticks}"))
}

/// Format a macOS native `libproc` identity string from boot session UUID + `(tv_sec, tv_usec)`.
pub fn format_darwin_identity(boot_id: &str, start_sec: u64, start_usec: u64) -> Option<String> {
    if start_usec >= 1_000_000 {
        return None;
    }
    let boot = normalize_boot_id(boot_id)?;
    Some(format!("darwin:{boot}:{start_sec}:{start_usec}"))
}

/// Check whether `pid` now belongs to the same process `recorded` names.
/// Only compares readings from the exact same provider; anything unreadable or unknown returns `Unknown`.
pub fn same_process(pid: u32, recorded: &str, probe: &dyn ProcessProbe) -> ProcessMatch {
    if pid <= 1 || pid > i32::MAX as u32 {
        return ProcessMatch::Unknown;
    }
    let Some((provider, expected)) = normalize_recorded_identity(recorded) else {
        return ProcessMatch::Unknown;
    };
    let Some(observed) = probe.identity(pid, Some(provider)) else {
        return ProcessMatch::Unknown;
    };
    if observed == expected {
        ProcessMatch::Same
    } else {
        ProcessMatch::Other
    }
}

/// Check whether a recorded `(pid, recorded_started)` process is alive, proven gone, or unknown.
///
/// Matches `src/runner-process.ts` `processGone`:
/// - `pid <= 1` -> `Unknown` (never signals 0 or 1).
/// - `exists(pid) == Absent` (`ESRCH`) -> `ProvenGone(NoSuchProcess)`.
/// - `exists(pid) == Unknown` -> `Unknown`.
/// - `exists(pid) == Present`:
///   - Unknown identity format -> `Unknown` (fail closed!).
///   - Same-provider reading unavailable -> re-check `exists(pid)`: only `Absent` (exited mid-probe)
///     proves gone; otherwise `Unknown` (e.g. `EPERM`, unreadable `/proc`).
///   - Same-provider reading differs -> `ProvenGone(IdentityMismatch)` (PID reuse!).
///   - Same-provider reading matches -> `Alive`.
pub fn verify_process_liveness(
    pid: u32,
    recorded_started: &str,
    probe: &dyn ProcessProbe,
) -> ProcessLiveness {
    if pid <= 1 || pid > i32::MAX as u32 {
        return ProcessLiveness::Unknown {
            reason: format!("invalid pid {pid}"),
        };
    }
    match probe.exists(pid) {
        ProcessExistence::Absent => {
            return ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess,
            };
        }
        ProcessExistence::Unknown => {
            return ProcessLiveness::Unknown {
                reason: format!("existence of pid {pid} could not be probed"),
            };
        }
        ProcessExistence::Present => {}
    }

    let Some((provider, expected)) = normalize_recorded_identity(recorded_started) else {
        return ProcessLiveness::Unknown {
            reason: "recorded process start identity has an unknown format".to_string(),
        };
    };

    let Some(observed) = probe.identity(pid, Some(provider)) else {
        // Close the exit-during-probe race without ever failing open on EPERM/unreadable /proc.
        if probe.exists(pid) == ProcessExistence::Absent {
            return ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess,
            };
        }
        return ProcessLiveness::Unknown {
            reason: format!("could not read {provider:?} identity for live pid {pid}"),
        };
    };

    if observed == expected {
        ProcessLiveness::Alive
    } else {
        ProcessLiveness::ProvenGone {
            reason: GoneReason::IdentityMismatch {
                recorded: expected,
                observed,
            },
        }
    }
}

/// Convenience boolean matching `src/runner-process.ts` `processGone`.
pub fn process_gone(pid: u32, recorded_started: &str, probe: &dyn ProcessProbe) -> bool {
    verify_process_liveness(pid, recorded_started, probe).is_proven_gone()
}

// ---- Native OS ProcessProbe (macOS libproc + Linux /proc) ------------------

/// Production OS process probe using direct kernel APIs (zero `/bin/ps` or `lsof` spawns).
#[derive(Debug, Default, Clone, Copy)]
pub struct NativeProcessProbe;

fn kill_probe(raw_target: libc::pid_t) -> ProcessExistence {
    // SAFETY: kill(target, 0) sends no signal and only queries kernel existence/permission.
    let rc = unsafe { libc::kill(raw_target, 0) };
    if rc == 0 {
        return ProcessExistence::Present;
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => ProcessExistence::Absent,
        Some(libc::EPERM) => ProcessExistence::Present,
        _ => ProcessExistence::Unknown,
    }
}

#[cfg(target_os = "macos")]
mod native_os {
    use super::*;

    const DARWIN_SZOMB: u32 = 5;

    pub fn boot_id() -> Option<String> {
        let name = b"kern.bootsessionuuid\0";
        let mut buf = [0u8; 64];
        let mut len = buf.len();
        // SAFETY: sysctlbyname reads the kernel boot UUID string into `buf`.
        let rc = unsafe {
            libc::sysctlbyname(
                name.as_ptr().cast(),
                buf.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || len == 0 {
            return None;
        }
        let slice = &buf[..len.min(buf.len())];
        let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
        let text = std::str::from_utf8(&slice[..end]).ok()?;
        normalize_boot_id(text)
    }

    pub fn inspect(pid: u32) -> Option<ProcessInfo> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo populates `info` for `PROC_PIDTBSDINFO`.
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                expected,
            )
        };
        if ret < expected {
            return None;
        }
        let name = c_char_buf_to_string(&info.pbi_name);
        let comm = if name.is_empty() {
            c_char_buf_to_string(&info.pbi_comm)
        } else {
            name
        };
        Some(ProcessInfo {
            pid: info.pbi_pid,
            ppid: info.pbi_ppid,
            pgid: info.pbi_pgid,
            uid: Some(info.pbi_uid),
            start_sec: Some(info.pbi_start_tvsec),
            start_usec: Some(info.pbi_start_tvusec),
            start_ticks: None,
            comm,
            has_tty: info.e_tdev != 0 && info.e_tdev != u32::MAX,
            is_zombie: info.pbi_status == DARWIN_SZOMB,
        })
    }

    pub fn cwd(pid: u32) -> Option<PathBuf> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let expected = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        // SAFETY: proc_pidinfo populates `info` for `PROC_PIDVNODEPATHINFO`.
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                (&mut info as *mut libc::proc_vnodepathinfo).cast(),
                expected,
            )
        };
        if ret < expected {
            return None;
        }
        let raw_bytes: &[u8] = unsafe {
            std::slice::from_raw_parts(
                info.pvi_cdir.vip_path.as_ptr().cast::<u8>(),
                std::mem::size_of_val(&info.pvi_cdir.vip_path),
            )
        };
        let nul = raw_bytes.iter().position(|&b| b == 0)?;
        if nul == 0 {
            return None;
        }
        let s = std::str::from_utf8(&raw_bytes[..nul]).ok()?;
        Some(PathBuf::from(s))
    }

    pub fn identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        match provider {
            Some(IdentityProvider::Proc) => None,
            Some(IdentityProvider::PsIso) => {
                let info = inspect(pid)?;
                unix_secs_to_iso(info.start_sec?)
            }
            Some(IdentityProvider::DarwinLibproc) | None => {
                let info = inspect(pid)?;
                let boot = boot_id()?;
                format_darwin_identity(&boot, info.start_sec?, info.start_usec?)
            }
        }
    }

    pub fn list_all_pids() -> Result<Vec<u32>, String> {
        // SAFETY: querying count with null buffer is documented by Apple libproc.
        let count_hint = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
        if count_hint <= 0 {
            return Err(format!(
                "proc_listallpids count failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let mut cap = (count_hint as usize).saturating_add(128);
        for _ in 0..4 {
            let mut pids: Vec<libc::pid_t> = vec![0; cap];
            let byte_len = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
            // SAFETY: pids buffer is properly sized and aligned for pid_t elements.
            let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), byte_len) };
            if got <= 0 {
                return Err(format!(
                    "proc_listallpids read failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let n = got as usize;
            if n < cap {
                pids.truncate(n);
                return Ok(pids
                    .into_iter()
                    .filter(|&p| p > 0)
                    .map(|p| p as u32)
                    .collect());
            }
            cap = cap.saturating_mul(2);
        }
        Err("proc_listallpids buffer repeatedly filled".to_string())
    }

    pub fn census() -> Result<Vec<ProcessInfo>, String> {
        let pids = list_all_pids()?;
        let mut rows = Vec::with_capacity(pids.len());
        for pid in pids {
            if let Some(info) = inspect(pid) {
                rows.push(info);
            }
        }
        if rows.is_empty() {
            return Err("process census returned no readable processes".to_string());
        }
        Ok(rows)
    }

    pub fn process_group_rss_bytes(pgid: u32) -> Option<u64> {
        if pgid <= 1 || pgid > i32::MAX as u32 {
            return None;
        }
        let mut pids: Vec<libc::pid_t> = vec![0; 256];
        let mut bytes_written;
        loop {
            let buf_bytes = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
            // SAFETY: proc_listpgrppids writes pid_t entries for `pgid` into `pids`.
            bytes_written = unsafe {
                libc::proc_listpgrppids(pgid as libc::pid_t, pids.as_mut_ptr().cast(), buf_bytes)
            };
            if bytes_written <= 0 {
                return Some(0);
            }
            let count = (bytes_written as usize) / std::mem::size_of::<libc::pid_t>();
            if count < pids.len() || pids.len() >= 16_384 {
                pids.truncate(count);
                break;
            }
            pids.resize(pids.len() * 2, 0);
        }
        let mut total: u64 = 0;
        let expected = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        for pid in pids {
            if pid <= 0 {
                continue;
            }
            let mut task: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
            // SAFETY: proc_pidinfo populates `task` for `PROC_PIDTASKINFO`.
            let ret = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTASKINFO,
                    0,
                    (&mut task as *mut libc::proc_taskinfo).cast(),
                    expected,
                )
            };
            if ret >= expected {
                total = total.saturating_add(task.pti_resident_size);
            }
        }
        Some(total)
    }

    fn c_char_buf_to_string(buf: &[libc::c_char]) -> String {
        let bytes: &[u8] =
            unsafe { std::slice::from_raw_parts(buf.as_ptr().cast::<u8>(), buf.len()) };
        let nul = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        match std::str::from_utf8(&bytes[..nul]) {
            Ok(s) => s.to_string(),
            Err(_) => String::from_utf8_lossy(&bytes[..nul]).into_owned(),
        }
    }
}

#[cfg(target_os = "linux")]
mod native_os {
    use super::*;

    pub fn boot_id() -> Option<String> {
        let raw = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        normalize_boot_id(&raw)
    }

    pub fn inspect(pid: u32) -> Option<ProcessInfo> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let raw = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let stat = parse_proc_stat(&raw)?;
        let uid = std::fs::read_to_string(format!("/proc/{pid}/status"))
            .ok()
            .and_then(|s| parse_proc_status_uid(&s));
        Some(ProcessInfo {
            pid,
            ppid: stat.ppid,
            pgid: stat.pgid,
            uid,
            start_sec: None,
            start_usec: None,
            start_ticks: Some(stat.start_ticks),
            comm: stat.comm,
            has_tty: stat.tty_nr != 0,
            is_zombie: stat.state == 'Z',
        })
    }

    pub fn cwd(pid: u32) -> Option<PathBuf> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
    }

    pub fn identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        match provider {
            // Never mix Linux /proc ticks with Darwin libproc or ps ISO wall-clock strings.
            Some(IdentityProvider::DarwinLibproc | IdentityProvider::PsIso) => None,
            Some(IdentityProvider::Proc) | None => {
                let info = inspect(pid)?;
                let boot = boot_id()?;
                format_proc_identity(&boot, info.start_ticks?)
            }
        }
    }

    pub fn census() -> Result<Vec<ProcessInfo>, String> {
        let entries = std::fs::read_dir("/proc").map_err(|e| format!("read /proc: {e}"))?;
        let mut rows = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(text) = name.to_str() else { continue };
            if !text.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(pid) = text.parse::<u32>() else {
                continue;
            };
            if let Some(info) = inspect(pid) {
                rows.push(info);
            }
        }
        if rows.is_empty() {
            return Err("process census from /proc returned no readable processes".to_string());
        }
        Ok(rows)
    }

    pub fn process_group_rss_bytes(pgid: u32) -> Option<u64> {
        if pgid <= 1 || pgid > i32::MAX as u32 {
            return None;
        }
        let entries = std::fs::read_dir("/proc").ok()?;
        let mut total_kb: u64 = 0;
        let mut saw_any_proc = false;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(text) = name.to_str() else { continue };
            if !text.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            saw_any_proc = true;
            let Ok(stat_raw) = std::fs::read_to_string(format!("/proc/{text}/stat")) else {
                continue;
            };
            let Some(stat) = parse_proc_stat(&stat_raw) else {
                continue;
            };
            if stat.pgid != pgid {
                continue;
            }
            if let Ok(status_raw) = std::fs::read_to_string(format!("/proc/{text}/status")) {
                if let Some(kb) = parse_proc_status_vm_rss_kb(&status_raw) {
                    total_kb = total_kb.saturating_add(kb);
                }
            }
        }
        if !saw_any_proc {
            return None;
        }
        Some(total_kb.saturating_mul(1024))
    }

    fn parse_proc_status_uid(status: &str) -> Option<u32> {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Uid:") {
                return rest.split_whitespace().next()?.parse().ok();
            }
        }
        None
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod native_os {
    use super::*;
    pub fn boot_id() -> Option<String> {
        None
    }
    pub fn inspect(_pid: u32) -> Option<ProcessInfo> {
        None
    }
    pub fn cwd(_pid: u32) -> Option<PathBuf> {
        None
    }
    pub fn identity(_pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
        None
    }
    pub fn census() -> Result<Vec<ProcessInfo>, String> {
        Err("process census unsupported on this platform".to_string())
    }
    pub fn process_group_rss_bytes(_pgid: u32) -> Option<u64> {
        None
    }
}

/// Parse `VmRSS:\s+<N> kB` from Linux `/proc/<pid>/status` (pure helper testable on every OS).
pub fn parse_proc_status_vm_rss_kb(status: &str) -> Option<u64> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let mut parts = rest.split_whitespace();
            let val = parts.next()?.parse::<u64>().ok()?;
            let unit = parts.next()?;
            if unit == "kB" && parts.next().is_none() {
                return Some(val);
            }
        }
    }
    None
}

impl ProcessProbe for NativeProcessProbe {
    fn exists(&self, pid: u32) -> ProcessExistence {
        if pid <= 1 || pid > i32::MAX as u32 {
            return ProcessExistence::Unknown;
        }
        kill_probe(pid as libc::pid_t)
    }

    fn pgid_exists(&self, pgid: u32) -> ProcessExistence {
        if pgid <= 1 || pgid > i32::MAX as u32 {
            return ProcessExistence::Unknown;
        }
        kill_probe(-(pgid as libc::pid_t))
    }

    fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        native_os::identity(pid, provider)
    }

    fn inspect(&self, pid: u32) -> Option<ProcessInfo> {
        native_os::inspect(pid)
    }

    fn cwd(&self, pid: u32) -> Option<PathBuf> {
        native_os::cwd(pid)
    }

    fn boot_id(&self) -> Option<String> {
        native_os::boot_id()
    }

    fn census(&self) -> Result<Vec<ProcessInfo>, String> {
        native_os::census()
    }
}

/// Read the total resident memory (in bytes) of every process in POSIX process group `pgid`.
pub fn native_process_group_rss_bytes(pgid: u32) -> Option<u64> {
    native_os::process_group_rss_bytes(pgid)
}

/// Compatibility identity helper matching TS `process-identity.ts` wire formats on disk:
/// - Linux: `proc:<boot-uuid>:<start-ticks>`
/// - macOS: UTC ISO second (`YYYY-MM-DDTHH:MM:SS.000Z`, read natively via `libproc`, zero `ps` spawn!)
pub fn compat_process_identity(pid: u32, probe: &dyn ProcessProbe) -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        probe.identity(pid, Some(IdentityProvider::Proc))
    }
    #[cfg(target_os = "macos")]
    {
        probe.identity(pid, Some(IdentityProvider::PsIso))
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (pid, probe);
        None
    }
}

/// Find every live process whose working directory is inside one of `paths`.
/// Fails closed (returns `Err`) if the OS process census cannot be read — never reports empty on error.
pub fn processes_in_dirs(
    paths: &[PathBuf],
    probe: &dyn ProcessProbe,
) -> Result<HashMap<PathBuf, Vec<u32>>, String> {
    let census = probe.census()?;
    let mut found: HashMap<PathBuf, Vec<u32>> = HashMap::new();
    if paths.is_empty() {
        return Ok(found);
    }
    let roots: Vec<(&PathBuf, PathBuf)> = paths
        .iter()
        .map(|p| {
            let real = std::fs::canonicalize(p).unwrap_or_else(|_| p.clone());
            (p, real)
        })
        .collect();
    for row in census {
        let Some(cwd) = probe.cwd(row.pid) else {
            continue;
        };
        for (orig, real) in &roots {
            if cwd == **orig || cwd.starts_with(orig) || cwd == *real || cwd.starts_with(real) {
                found.entry((*orig).clone()).or_default().push(row.pid);
            }
        }
    }
    Ok(found)
}

// ---- Machine & Boot Identity Helpers (parity with machine-identity.ts / boot-identity.ts) ----

/// Description of the local machine for custody comparisons.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineContext {
    pub machine_id: Option<String>,
    pub hosts: Vec<String>,
    pub current_pid: u32,
}

impl MachineContext {
    pub fn is_this_machine(&self, host: &str, machine_id: Option<&str>) -> bool {
        if let Some(witness_id) = machine_id {
            return self.machine_id.as_deref() == Some(witness_id);
        }
        self.hosts.iter().any(|h| h == host)
    }

    pub fn same_machine_host(&self, seen_host: &str, expected_host: &str) -> bool {
        if seen_host == expected_host {
            return true;
        }
        self.hosts.iter().any(|h| h == expected_host) && self.hosts.iter().any(|h| h == seen_host)
    }
}

/// Exact parity with `src/boot-identity.ts` `provenDeadByBootChange`:
/// proven dead ONLY when the witness names THIS machine, carries a valid boot UUID,
/// this host's current boot UUID is valid and known, and the two differ.
pub fn proven_dead_by_boot_change(
    witness_host: &str,
    witness_boot_id: Option<&str>,
    witness_machine_id: Option<&str>,
    machine: &MachineContext,
    current_boot_id: Option<&str>,
) -> bool {
    if !machine.is_this_machine(witness_host, witness_machine_id) {
        return false;
    }
    let Some(seen) = witness_boot_id.and_then(normalize_boot_id) else {
        return false;
    };
    let Some(now) = current_boot_id.and_then(normalize_boot_id) else {
        return false;
    };
    seen != now
}

// ---- Worktree Occupancy Check (parity with src/worktree.ts:139-156, 281-320) ----

pub const WORKTREE_LEASE_MARKER: &str = ".standing-orders-lease";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum WorktreeOccupancy {
    /// Cleanly verified unoccupied (neither `.occupancy` reservation nor `.standing-orders-lease` is live).
    Unheld,
    /// Held by a live or foreign process.
    Held { by: u32, reason: String },
    /// Occupancy note could not be read or parsed — fail closed, NEVER treat as unheld.
    Unreadable { reason: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorktreeReservation {
    pid: i64,
    host: String,
    boot_id: Option<String>,
    token: String,
    #[serde(default)]
    machine_id: Option<String>,
}

/// Open and read a small regular file without following symlinks (`O_NOFOLLOW | O_NONBLOCK`).
/// Returns `Ok(None)` on `ENOENT`, `Ok(Some(text))` on regular file, `Err(reason)` on symlink/error.
fn read_regular_nofollow(path: &Path, max_bytes: usize) -> Result<Option<String>, String> {
    use std::ffi::CString;
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::FromRawFd;

    let c_path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "path contains interior NUL".to_string())?;
    // SAFETY: c_path is NUL-terminated; O_NOFOLLOW rejects symlinks without TOCTOU.
    let fd = unsafe {
        libc::open(
            c_path.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(format!("open {}: {err}", path.display()));
    }
    // SAFETY: fd exclusively owned by this function.
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fstat on open descriptor.
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(format!(
            "fstat {}: {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let mut buf = Vec::new();
    (&mut file)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read {}: {e}", path.display()))?;
    if buf.len() > max_bytes {
        return Err(format!("{} exceeds maximum size", path.display()));
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| format!("{} is not valid UTF-8", path.display()))
}

/// Inspect `<worktree>.occupancy` and `<worktree>/.standing-orders-lease` fail-closed.
/// Mirrors `src/worktree.ts` `worktreeProcessOccupancy` without following symlinks.
pub fn check_worktree_occupancy(
    worktree: &Path,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> WorktreeOccupancy {
    let mut res_os = worktree.as_os_str().to_os_string();
    res_os.push(".occupancy");
    let res_path = PathBuf::from(res_os);

    match read_regular_nofollow(&res_path, 16 * 1024) {
        Ok(Some(raw)) => {
            let parsed: WorktreeReservation = match serde_json::from_str(&raw) {
                Ok(p) => p,
                Err(_) => {
                    return WorktreeOccupancy::Unreadable {
                        reason: "malformed worktree reservation JSON".to_string(),
                    };
                }
            };
            if parsed.pid <= 0 || parsed.pid > i64::from(i32::MAX) || parsed.token.is_empty() {
                return WorktreeOccupancy::Unreadable {
                    reason: "invalid worktree reservation fields".to_string(),
                };
            }
            let pid = parsed.pid as u32;
            let same_machine = machine.is_this_machine(&parsed.host, parsed.machine_id.as_deref());
            if !same_machine {
                return WorktreeOccupancy::Held {
                    by: pid,
                    reason: format!("worktree reserved by foreign machine {}", parsed.host),
                };
            }
            if pid != machine.current_pid {
                let boot_dead = proven_dead_by_boot_change(
                    &parsed.host,
                    parsed.boot_id.as_deref(),
                    parsed.machine_id.as_deref(),
                    machine,
                    probe.boot_id().as_deref(),
                );
                if !boot_dead && probe.exists(pid) != ProcessExistence::Absent {
                    return WorktreeOccupancy::Held {
                        by: pid,
                        reason: format!("worktree reservation held by pid {pid}"),
                    };
                }
            }
        }
        Ok(None) => {}
        Err(reason) => return WorktreeOccupancy::Unreadable { reason },
    }

    let marker_path = worktree.join(WORKTREE_LEASE_MARKER);
    match read_regular_nofollow(&marker_path, 4 * 1024) {
        Ok(Some(raw)) => {
            let parts: Vec<&str> = raw.split_whitespace().collect();
            let Some(pid) = parts.first().and_then(|s| s.parse::<u32>().ok()) else {
                return WorktreeOccupancy::Unreadable {
                    reason: "worktree lease marker has invalid pid".to_string(),
                };
            };
            if pid <= 1 || pid > i32::MAX as u32 {
                return WorktreeOccupancy::Unreadable {
                    reason: format!("worktree lease marker has out-of-range pid {pid}"),
                };
            }
            let is_group = parts.get(2).copied() == Some("group");
            let note_boot = parts.get(3).copied();
            let note_host = parts.get(4).copied();
            let note_machine = parts.get(5).copied().filter(|&m| m != "unknown");

            if let Some(host) = note_host {
                if !machine.is_this_machine(host, note_machine) {
                    return WorktreeOccupancy::Held {
                        by: pid,
                        reason: format!("worktree lease marker belongs to foreign machine {host}"),
                    };
                }
                if proven_dead_by_boot_change(
                    host,
                    note_boot,
                    note_machine,
                    machine,
                    probe.boot_id().as_deref(),
                ) {
                    return WorktreeOccupancy::Unheld;
                }
            }
            if pid == machine.current_pid && !is_group {
                return WorktreeOccupancy::Unheld;
            }
            if is_group && probe.pgid_exists(pid) != ProcessExistence::Absent {
                return WorktreeOccupancy::Held {
                    by: pid,
                    reason: format!("worktree process group {pid} is still present or unknown"),
                };
            }
            if probe.exists(pid) != ProcessExistence::Absent {
                return WorktreeOccupancy::Held {
                    by: pid,
                    reason: format!("worktree process {pid} is still present or unknown"),
                };
            }
            WorktreeOccupancy::Unheld
        }
        Ok(None) => WorktreeOccupancy::Unheld,
        Err(reason) => WorktreeOccupancy::Unreadable { reason },
    }
}

// ---- 5-Condition Proof-of-Absence (plan-v3 §2.6) ---------------------------

/// Which absence policy applies to a run/claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunAbsenceMode {
    /// Strict `settleProcesslessClaims` semantics (`src/store.ts:17362`):
    /// zero `run_process` rows allowed at all (not even exited or reserved).
    ProcesslessClaim,
    /// Full crash-recovery absence proof before redispatch (`plan-v3` §2.6):
    /// allows settled witnesses or witnesses whose PID/PGID are proven dead by native identity
    /// or verified same-machine boot change.
    RecoveryBeforeRedispatch,
}

/// One row from `run_process` inspected during proof-of-absence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunProcessWitness {
    pub witness_id: i64,
    /// `None` means a reserved pre-spawn witness whose OS PID was never written (unknown!).
    pub pid: Option<u32>,
    pub process_group: bool,
    /// Recorded start identity when known (`proc:...`, `darwin:...`, or ISO second).
    pub recorded_started: Option<String>,
    pub host: String,
    pub machine_id: Option<String>,
    pub boot_id: Option<String>,
    pub observed_at: Option<String>,
    pub exited_at: Option<String>,
    /// Native OS containment (`cgroup`, `job-object`) if present.
    pub container_empty: Option<bool>,
}

/// Observed state of the run's detached host record (`<stateDir>/run-hosts/run-<id>.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum HostAbsenceState {
    Alive {
        pid: u32,
    },
    Exited {
        run_id: i64,
    },
    UnsupportedVersion {
        message: String,
    },
    UntrustedOrUnreadable {
        reason: String,
    },
    /// Host record existed, its process was proven gone by identity, AND re-checking `exit.json`
    /// confirmed no exit record was written.
    Crashed {
        pid: u32,
        reason: String,
    },
    /// Verified that the private `run-hosts/` directory is trusted and readable, and `run-<id>.json`
    /// is absent (`ENOENT`). By itself this NEVER proves absence.
    NoRecordInPrivateDir,
    /// Caller did not check run-host storage (fail closed!).
    Unchecked,
}

/// Observed state of worktree occupancy for proof-of-absence.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum WorktreeAbsenceInput {
    /// Run has no worktree (e.g. reviewer).
    NoWorktree,
    /// Worktree occupancy was explicitly checked.
    Checked(WorktreeOccupancy),
    /// Run has a worktree but occupancy was not checked (fail closed!).
    Unchecked,
}

/// All 5 inputs required to prove a run/claim has no live process anywhere on this host.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAbsenceInput {
    pub run_id: i64,
    pub mode: RunAbsenceMode,
    /// Whether the authoritative `run` row itself was read from the database.
    /// A missing run record NEVER proves absence!
    pub run_record_present: bool,
    /// `run.provider_started_at`: must be `None`, and is NEVER sufficient proof by itself.
    pub provider_started_at: Option<String>,
    /// `run_process` rows for this run (and owned child runs). `None` = unreadable (fail closed!).
    pub witnesses: Option<Vec<RunProcessWitness>>,
    /// In-process tracked child count (`ownedProcessCount`). `None` = unknown (fail closed!).
    pub owned_subprocess_count: Option<usize>,
    /// Worktree occupancy check result.
    pub worktree: WorktreeAbsenceInput,
    /// Run-host record inspection result.
    pub host_record: HostAbsenceState,
    /// Whether a detached run-host record is expected to exist (e.g. `dispatch_attempt.phase`
    /// reached `witnessed`/`spawned`/`running`). When `true`, `NoRecordInPrivateDir` blocks absence!
    pub expect_host_record: bool,
    /// Whether `PROCESSLESS_CLAIM_GRACE_MS` (or immediate stop/startup override) is satisfied.
    pub grace_elapsed: bool,
    /// Optional run finish timestamp for legacy witness birth-after-finish checks.
    pub run_finished_at: Option<String>,
}

/// Concrete reason why absence could not be proven.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum AbsenceBlocker {
    MissingRunRecord,
    ProviderStarted {
        started_at: String,
    },
    WitnessListUnreadable,
    ProcesslessRunHasWitnesses {
        count: usize,
    },
    UnsettledWitnessWithoutPid {
        witness_id: i64,
    },
    ForeignWitness {
        witness_id: i64,
        host: String,
    },
    WitnessAliveOrUnknown {
        witness_id: i64,
        pid: u32,
        reason: String,
    },
    WitnessGroupAliveOrUnknown {
        witness_id: i64,
        pgid: u32,
    },
    ContainerNotProvenEmpty {
        witness_id: i64,
    },
    OwnedSubprocessesUnknown,
    OwnedSubprocessesActive {
        count: usize,
    },
    WorktreeUnchecked,
    WorktreeHeld {
        by: u32,
        reason: String,
    },
    WorktreeUnreadable {
        reason: String,
    },
    HostRecordUnchecked,
    HostAlive {
        pid: u32,
    },
    HostExitedUnread {
        run_id: i64,
    },
    HostUnsupportedVersion {
        message: String,
    },
    HostStorageUntrusted {
        reason: String,
    },
    MissingExpectedHostRecord,
    GracePeriodNotElapsed,
}

/// Structured evidence returned ONLY when every one of the 5 absence conditions holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AbsenceEvidence {
    pub run_id: i64,
    pub mode: RunAbsenceMode,
    pub witnesses_checked: usize,
    pub host_state: String,
}

/// Result of `prove_run_absent`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "kebab-case")]
pub enum AbsenceProof {
    ProvenAbsent(AbsenceEvidence),
    NotProven { blockers: Vec<AbsenceBlocker> },
}

impl AbsenceProof {
    pub fn is_proven_absent(&self) -> bool {
        matches!(self, AbsenceProof::ProvenAbsent(_))
    }
}

/// Evaluate all 5 absence conditions from plan-v3 §2.6.
///
/// Never treats `provider_started_at IS NULL` alone or any missing/unreadable record as absence.
pub fn prove_run_absent(
    input: &RunAbsenceInput,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> AbsenceProof {
    let mut blockers = Vec::new();

    // Condition 1: authoritative run record present AND provider_started_at IS NULL.
    if !input.run_record_present {
        blockers.push(AbsenceBlocker::MissingRunRecord);
    }
    if let Some(ref started_at) = input.provider_started_at {
        blockers.push(AbsenceBlocker::ProviderStarted {
            started_at: started_at.clone(),
        });
    }

    // Condition 2: process witnesses (`run_process`).
    let mut witnesses_checked = 0usize;
    match &input.witnesses {
        None => blockers.push(AbsenceBlocker::WitnessListUnreadable),
        Some(list) => {
            witnesses_checked = list.len();
            if input.mode == RunAbsenceMode::ProcesslessClaim && !list.is_empty() {
                blockers.push(AbsenceBlocker::ProcesslessRunHasWitnesses { count: list.len() });
            } else {
                let current_boot = probe.boot_id();
                for w in list {
                    check_witness_absent(
                        w,
                        machine,
                        current_boot.as_deref(),
                        input.run_finished_at.as_deref(),
                        probe,
                        &mut blockers,
                    );
                }
            }
        }
    }

    // Condition 3: in-process tracked children (`ownedProcessCount == 0`).
    match input.owned_subprocess_count {
        None => blockers.push(AbsenceBlocker::OwnedSubprocessesUnknown),
        Some(0) => {}
        Some(count) => blockers.push(AbsenceBlocker::OwnedSubprocessesActive { count }),
    }

    // Condition 4: worktree occupancy verified unheld (fail closed on unreadable or unchecked).
    match &input.worktree {
        WorktreeAbsenceInput::NoWorktree => {}
        WorktreeAbsenceInput::Unchecked => blockers.push(AbsenceBlocker::WorktreeUnchecked),
        WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unheld) => {}
        WorktreeAbsenceInput::Checked(WorktreeOccupancy::Held { by, reason }) => {
            blockers.push(AbsenceBlocker::WorktreeHeld {
                by: *by,
                reason: reason.clone(),
            });
        }
        WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unreadable { reason }) => {
            blockers.push(AbsenceBlocker::WorktreeUnreadable {
                reason: reason.clone(),
            });
        }
    }

    // Condition 5: run-host record (no live, exited, unsupported, untrusted, or missing-when-expected host).
    let host_state = match &input.host_record {
        HostAbsenceState::Unchecked => {
            blockers.push(AbsenceBlocker::HostRecordUnchecked);
            "unchecked"
        }
        HostAbsenceState::Alive { pid } => {
            blockers.push(AbsenceBlocker::HostAlive { pid: *pid });
            "alive"
        }
        HostAbsenceState::Exited { run_id } => {
            blockers.push(AbsenceBlocker::HostExitedUnread { run_id: *run_id });
            "exited"
        }
        HostAbsenceState::UnsupportedVersion { message } => {
            blockers.push(AbsenceBlocker::HostUnsupportedVersion {
                message: message.clone(),
            });
            "unsupported-version"
        }
        HostAbsenceState::UntrustedOrUnreadable { reason } => {
            blockers.push(AbsenceBlocker::HostStorageUntrusted {
                reason: reason.clone(),
            });
            "untrusted"
        }
        HostAbsenceState::NoRecordInPrivateDir => {
            if input.expect_host_record {
                blockers.push(AbsenceBlocker::MissingExpectedHostRecord);
            }
            "no-record"
        }
        HostAbsenceState::Crashed { .. } => "crashed",
    };

    if !input.grace_elapsed {
        blockers.push(AbsenceBlocker::GracePeriodNotElapsed);
    }

    if blockers.is_empty() {
        AbsenceProof::ProvenAbsent(AbsenceEvidence {
            run_id: input.run_id,
            mode: input.mode,
            witnesses_checked,
            host_state: host_state.to_string(),
        })
    } else {
        AbsenceProof::NotProven { blockers }
    }
}

fn check_witness_absent(
    w: &RunProcessWitness,
    machine: &MachineContext,
    current_boot: Option<&str>,
    run_finished_at: Option<&str>,
    probe: &dyn ProcessProbe,
    blockers: &mut Vec<AbsenceBlocker>,
) {
    // Native OS container (cgroup / Job Object): authoritative ONLY when kernel proved it empty.
    if let Some(empty) = w.container_empty {
        if empty {
            return;
        }
        if proven_dead_by_boot_change(
            &w.host,
            w.boot_id.as_deref(),
            w.machine_id.as_deref(),
            machine,
            current_boot,
        ) {
            return;
        }
        blockers.push(AbsenceBlocker::ContainerNotProvenEmpty {
            witness_id: w.witness_id,
        });
        return;
    }

    // A single-process witness with a recorded exit is final; a process group still requires
    // OS proof that no group members survived the leader (`src/process-liveness.ts:82-85`).
    if !w.process_group && w.exited_at.is_some() {
        return;
    }

    if !machine.is_this_machine(&w.host, w.machine_id.as_deref()) {
        blockers.push(AbsenceBlocker::ForeignWitness {
            witness_id: w.witness_id,
            host: w.host.clone(),
        });
        return;
    }

    if proven_dead_by_boot_change(
        &w.host,
        w.boot_id.as_deref(),
        w.machine_id.as_deref(),
        machine,
        current_boot,
    ) {
        return;
    }

    let Some(pid) = w.pid else {
        // Reserved pre-spawn witness without PID: cannot prove absence without a boot change.
        if w.exited_at.is_none() {
            blockers.push(AbsenceBlocker::UnsettledWitnessWithoutPid {
                witness_id: w.witness_id,
            });
        }
        return;
    };

    // Check individual PID by start identity (when recorded) or ESRCH + newer-birth proof.
    // Track explicitly whether PID reuse was proved (without re-querying probe.exists later).
    let pid_reuse_proved = if let Some(ref recorded) = w.recorded_started {
        match verify_process_liveness(pid, recorded, probe) {
            ProcessLiveness::ProvenGone {
                reason: GoneReason::IdentityMismatch { .. },
            } => true,
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess,
            } => false,
            ProcessLiveness::Alive => {
                blockers.push(AbsenceBlocker::WitnessAliveOrUnknown {
                    witness_id: w.witness_id,
                    pid,
                    reason: "witnessed process is still running with matching start identity"
                        .to_string(),
                });
                false
            }
            ProcessLiveness::Unknown { reason } => {
                blockers.push(AbsenceBlocker::WitnessAliveOrUnknown {
                    witness_id: w.witness_id,
                    pid,
                    reason,
                });
                false
            }
        }
    } else {
        match probe.exists(pid) {
            ProcessExistence::Absent => false,
            ProcessExistence::Unknown => {
                blockers.push(AbsenceBlocker::WitnessAliveOrUnknown {
                    witness_id: w.witness_id,
                    pid,
                    reason: "pid existence could not be probed".to_string(),
                });
                false
            }
            ProcessExistence::Present => {
                // Legacy witness without a tagged start identity: only a provably newer birth
                // strictly after BOTH observed_at and run_finished_at proves PID reuse.
                if proven_newer_birth(pid, w.observed_at.as_deref(), run_finished_at, probe) {
                    true
                } else {
                    blockers.push(AbsenceBlocker::WitnessAliveOrUnknown {
                        witness_id: w.witness_id,
                        pid,
                        reason: "witnessed pid is present and not proven reused".to_string(),
                    });
                    false
                }
            }
        }
    };

    // For a process group witness, the entire POSIX process group must also be gone
    // (unless proven PID reuse of the leader PID already implies the old group ended, or ESRCH).
    if w.process_group && probe.pgid_exists(pid) != ProcessExistence::Absent && !pid_reuse_proved {
        blockers.push(AbsenceBlocker::WitnessGroupAliveOrUnknown {
            witness_id: w.witness_id,
            pgid: pid,
        });
    }
}

/// Conservative newer-birth check for legacy witnesses lacking a tagged start identity
/// (mirrors `src/process-liveness.ts` `newerMacProcess`: strict `>` on whole seconds after both
/// `observed_at` and `finished_at`).
fn proven_newer_birth(
    pid: u32,
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    probe: &dyn ProcessProbe,
) -> bool {
    let Some(obs_ms) = observed_at.and_then(parse_iso_timestamp_ms) else {
        return false;
    };
    let Some(fin_ms) = finished_at.and_then(parse_iso_timestamp_ms) else {
        return false;
    };
    let Some(info) = probe.inspect(pid) else {
        return false;
    };
    let Some(born_sec) = info.start_sec else {
        return false;
    };
    let Some(born_sec_ms) = i64::try_from(born_sec)
        .ok()
        .and_then(|s| s.checked_mul(1_000))
    else {
        return false;
    };
    let cutoff = obs_ms.max(fin_ms);
    born_sec_ms > cutoff
}

// ---- RFC 2104 HMAC-SHA256 & Hex Utilities (zero extra crate dependencies) ----

/// Compute RFC 2104 HMAC-SHA256 over `message` with `key`.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut k_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let hashed = Sha256::digest(key);
        k_block[..32].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= k_block[i];
        opad[i] ^= k_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut bytes = [0u8; 32];
    bytes.copy_from_slice(&out);
    bytes
}

/// Hex-encode bytes as lowercase ASCII hex.
pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Decode a strict lowercase hex string of even length.
pub fn hex_decode_strict_lower(hex: &str) -> Option<Vec<u8>> {
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let (chunks, _) = hex.as_bytes().as_chunks::<2>();
    for &[hi_b, lo_b] in chunks {
        let hi = hex_nibble_lower(hi_b)?;
        let lo = hex_nibble_lower(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn hex_nibble_lower(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

/// Constant-time verification of a 64-char lowercase hex HMAC-SHA256 signature.
pub fn verify_hmac_sha256_hex(key: &[u8], message: &[u8], signature_hex: &str) -> bool {
    if signature_hex.len() != 64 {
        return false;
    }
    let Some(sig_bytes) = hex_decode_strict_lower(signature_hex) else {
        return false;
    };
    let expected = hmac_sha256(key, message);
    constant_time_eq(&sig_bytes, &expected)
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::sync::Mutex;

    #[derive(Debug, Clone)]
    pub struct FakeProc {
        pub existence: ProcessExistence,
        pub identities: HashMap<IdentityProvider, String>,
        pub info: Option<ProcessInfo>,
        pub cwd: Option<PathBuf>,
    }

    #[derive(Default)]
    pub struct FakeProbe {
        pub procs: Mutex<HashMap<u32, FakeProc>>,
        pub pgids: Mutex<HashMap<u32, ProcessExistence>>,
        pub boot: Mutex<Option<String>>,
        pub census_error: Mutex<Option<String>>,
    }

    impl FakeProbe {
        pub fn new(boot_id: Option<&str>) -> Self {
            Self {
                procs: Mutex::new(HashMap::new()),
                pgids: Mutex::new(HashMap::new()),
                boot: Mutex::new(boot_id.map(str::to_string)),
                census_error: Mutex::new(None),
            }
        }

        pub fn set_alive(&self, pid: u32, provider: IdentityProvider, started: &str) {
            let mut map = self.procs.lock().unwrap();
            let entry = map.entry(pid).or_insert_with(|| FakeProc {
                existence: ProcessExistence::Present,
                identities: HashMap::new(),
                info: Some(ProcessInfo {
                    pid,
                    ppid: 1,
                    pgid: pid,
                    uid: Some(501),
                    start_sec: iso_second_to_unix_secs(started).and_then(|s| u64::try_from(s).ok()),
                    start_usec: Some(0),
                    start_ticks: None,
                    comm: "node".to_string(),
                    has_tty: false,
                    is_zombie: false,
                }),
                cwd: None,
            });
            entry.existence = ProcessExistence::Present;
            entry.identities.insert(provider, started.to_string());
            if let Some(sec) = iso_second_to_unix_secs(started).and_then(|s| u64::try_from(s).ok())
            {
                if let Some(ref mut info) = entry.info {
                    info.start_sec = Some(sec);
                }
            }
        }

        pub fn set_existence(&self, pid: u32, existence: ProcessExistence) {
            let mut map = self.procs.lock().unwrap();
            let entry = map.entry(pid).or_insert_with(|| FakeProc {
                existence,
                identities: HashMap::new(),
                info: None,
                cwd: None,
            });
            entry.existence = existence;
        }

        pub fn remove(&self, pid: u32) {
            self.procs.lock().unwrap().remove(&pid);
            self.pgids.lock().unwrap().remove(&pid);
        }

        pub fn set_pgid(&self, pgid: u32, existence: ProcessExistence) {
            self.pgids.lock().unwrap().insert(pgid, existence);
        }

        pub fn set_cwd(&self, pid: u32, path: PathBuf) {
            if let Some(entry) = self.procs.lock().unwrap().get_mut(&pid) {
                entry.cwd = Some(path);
            }
        }
    }

    impl ProcessProbe for FakeProbe {
        fn exists(&self, pid: u32) -> ProcessExistence {
            self.procs
                .lock()
                .unwrap()
                .get(&pid)
                .map(|p| p.existence)
                .unwrap_or(ProcessExistence::Absent)
        }

        fn pgid_exists(&self, pgid: u32) -> ProcessExistence {
            if let Some(&ex) = self.pgids.lock().unwrap().get(&pgid) {
                return ex;
            }
            self.exists(pgid)
        }

        fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
            let map = self.procs.lock().unwrap();
            let entry = map.get(&pid)?;
            if entry.existence != ProcessExistence::Present {
                return None;
            }
            match provider {
                Some(p) => entry.identities.get(&p).cloned(),
                None => entry
                    .identities
                    .get(&IdentityProvider::DarwinLibproc)
                    .or_else(|| entry.identities.get(&IdentityProvider::Proc))
                    .or_else(|| entry.identities.get(&IdentityProvider::PsIso))
                    .cloned(),
            }
        }

        fn inspect(&self, pid: u32) -> Option<ProcessInfo> {
            self.procs
                .lock()
                .unwrap()
                .get(&pid)
                .and_then(|p| p.info.clone())
        }

        fn cwd(&self, pid: u32) -> Option<PathBuf> {
            self.procs
                .lock()
                .unwrap()
                .get(&pid)
                .and_then(|p| p.cwd.clone())
        }

        fn boot_id(&self) -> Option<String> {
            self.boot.lock().unwrap().clone()
        }

        fn census(&self) -> Result<Vec<ProcessInfo>, String> {
            if let Some(ref err) = *self.census_error.lock().unwrap() {
                return Err(err.clone());
            }
            Ok(self
                .procs
                .lock()
                .unwrap()
                .values()
                .filter_map(|p| p.info.clone())
                .collect())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::FakeProbe;
    use super::*;
    use std::process::{Command, Stdio};

    const BOOT_A: &str = "0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b";
    const BOOT_B: &str = "11111111-2222-4333-8444-555555555555";

    fn local_machine() -> MachineContext {
        MachineContext {
            machine_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            hosts: vec!["workstation.local".to_string()],
            current_pid: std::process::id(),
        }
    }

    fn base_absent_input() -> RunAbsenceInput {
        RunAbsenceInput {
            run_id: 42,
            mode: RunAbsenceMode::RecoveryBeforeRedispatch,
            run_record_present: true,
            provider_started_at: None,
            witnesses: Some(vec![]),
            owned_subprocess_count: Some(0),
            worktree: WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unheld),
            host_record: HostAbsenceState::NoRecordInPrivateDir,
            expect_host_record: false,
            grace_elapsed: true,
            run_finished_at: None,
        }
    }

    #[test]
    fn native_probe_reads_own_process_and_child_lifecycle() {
        let probe = NativeProcessProbe;
        let self_pid = std::process::id();

        assert_eq!(probe.exists(self_pid), ProcessExistence::Present);
        assert_eq!(probe.exists(0), ProcessExistence::Unknown);
        assert_eq!(probe.exists(1), ProcessExistence::Unknown);

        let info = probe
            .inspect(self_pid)
            .expect("native inspect should read current process");
        assert_eq!(info.pid, self_pid);
        assert!(info.ppid > 0);
        assert!(info.pgid > 0);

        let native_id = probe
            .identity(self_pid, None)
            .expect("native identity for self");
        assert_eq!(
            verify_process_liveness(self_pid, &native_id, &probe),
            ProcessLiveness::Alive
        );
        assert!(!process_gone(self_pid, &native_id, &probe));

        // Compatibility ISO / proc identity also matches self natively (zero /bin/ps spawn).
        let compat_id = compat_process_identity(self_pid, &probe).expect("compat identity");
        assert_eq!(
            verify_process_liveness(self_pid, &compat_id, &probe),
            ProcessLiveness::Alive
        );

        // Current working directory matches std::env::current_dir() without lsof.
        let native_cwd = probe.cwd(self_pid).expect("native cwd");
        let expected_cwd = std::fs::canonicalize(std::env::current_dir().unwrap()).unwrap();
        let actual_cwd = std::fs::canonicalize(native_cwd).unwrap();
        assert_eq!(actual_cwd, expected_cwd);

        // Spawn a real short-lived child, verify Alive, kill & reap, verify ProvenGone(NoSuchProcess).
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let cpid = child.id();
        let child_id = probe.identity(cpid, None).expect("child native identity");
        assert_eq!(
            verify_process_liveness(cpid, &child_id, &probe),
            ProcessLiveness::Alive
        );
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(
            verify_process_liveness(cpid, &child_id, &probe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess
            }
        );
    }

    #[test]
    fn start_time_mismatch_and_pid_reuse_prove_original_process_gone() {
        let probe = FakeProbe::new(Some(BOOT_A));

        // 1. macOS DarwinLibproc microsecond start-time mismatch (same second, different tv_usec!).
        let old_darwin = format!("darwin:{BOOT_A}:1796718397:100000");
        let new_darwin = format!("darwin:{BOOT_A}:1796718397:100001");
        probe.set_alive(4200, IdentityProvider::DarwinLibproc, &new_darwin);
        assert_eq!(same_process(4200, &old_darwin, &probe), ProcessMatch::Other);
        assert_eq!(
            verify_process_liveness(4200, &old_darwin, &probe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::IdentityMismatch {
                    recorded: old_darwin.clone(),
                    observed: new_darwin.clone(),
                }
            }
        );
        assert_eq!(
            verify_process_liveness(4200, &new_darwin, &probe),
            ProcessLiveness::Alive
        );

        // 2. macOS DarwinLibproc reboot (different boot UUID, identical tv_sec & tv_usec).
        let post_reboot_darwin = format!("darwin:{BOOT_B}:1796718397:100000");
        probe.set_alive(4201, IdentityProvider::DarwinLibproc, &post_reboot_darwin);
        assert_eq!(
            verify_process_liveness(4201, &old_darwin, &probe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::IdentityMismatch {
                    recorded: old_darwin,
                    observed: post_reboot_darwin,
                }
            }
        );

        // 3. Linux /proc start_ticks mismatch (PID reused after exit).
        let old_proc = format!("proc:{BOOT_A}:123456");
        let new_proc = format!("proc:{BOOT_A}:999999");
        probe.set_alive(4202, IdentityProvider::Proc, &new_proc);
        assert_eq!(same_process(4202, &old_proc, &probe), ProcessMatch::Other);
        assert!(process_gone(4202, &old_proc, &probe));
        assert!(!process_gone(4202, &new_proc, &probe));

        // 4. Linux /proc boot_id change with identical ticks (PID reused after reboot).
        let reboot_proc = format!("proc:{BOOT_B}:123456");
        probe.set_alive(4203, IdentityProvider::Proc, &reboot_proc);
        assert!(process_gone(4203, &old_proc, &probe));

        // 5. Legacy ISO-second / raw ps lstart start-time mismatch.
        probe.set_alive(4204, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        assert!(process_gone(4204, "2026-10-29T11:59:59.000Z", &probe));
        assert!(process_gone(4204, "Thu Oct 29 11:59:59 2026", &probe));
        assert!(!process_gone(4204, "2026-10-29T13:00:00.000Z", &probe));
        assert!(!process_gone(4204, "Thu Oct 29 13:00:00 2026", &probe));
    }

    #[test]
    fn provider_mismatch_eperm_and_unknown_formats_fail_closed() {
        let probe = FakeProbe::new(Some(BOOT_A));

        // Present process whose identity cannot be read (e.g. EPERM or unreadable /proc).
        probe.set_existence(5001, ProcessExistence::Present);
        assert!(!process_gone(5001, &format!("proc:{BOOT_A}:42"), &probe));
        assert!(matches!(
            verify_process_liveness(5001, &format!("proc:{BOOT_A}:42"), &probe),
            ProcessLiveness::Unknown { .. }
        ));

        // Cross-provider isolation: recorded PsIso, only Proc readable now -> Unknown (never Gone!).
        probe.set_alive(5002, IdentityProvider::Proc, &format!("proc:{BOOT_A}:4242"));
        assert!(!process_gone(5002, "2026-10-29T11:59:59.000Z", &probe));
        assert_eq!(
            same_process(5002, "2026-10-29T11:59:59.000Z", &probe),
            ProcessMatch::Unknown
        );

        // Recorded Proc, only PsIso readable now -> Unknown (never Gone!).
        probe.set_alive(5003, IdentityProvider::PsIso, "2026-10-29T11:59:59.000Z");
        assert!(!process_gone(5003, &format!("proc:{BOOT_A}:4242"), &probe));

        // Unknown format string -> Unknown while PID exists.
        probe.set_alive(5004, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        assert!(!process_gone(5004, "boot:7:4242", &probe));

        // Existence unknown -> Unknown.
        probe.set_existence(5005, ProcessExistence::Unknown);
        assert!(!process_gone(5005, "2026-10-29T11:59:59.000Z", &probe));

        // Invalid PID (0 or 1) -> Unknown.
        assert!(!process_gone(0, "2026-10-29T11:59:59.000Z", &probe));
        assert!(!process_gone(1, "2026-10-29T11:59:59.000Z", &probe));
    }

    #[test]
    fn linux_proc_stat_parser_handles_adversarial_comm_and_rejects_malformed() {
        let normal = "777 (node) S 1 777 777 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 123456 1000000 200 18446744073709551615\n";
        let parsed = parse_proc_stat(normal).expect("valid stat");
        assert_eq!(parsed.comm, "node");
        assert_eq!(parsed.state, 'S');
        assert_eq!(parsed.ppid, 1);
        assert_eq!(parsed.pgid, 777);
        assert_eq!(parsed.start_ticks, 123456);

        // Adversarial comm containing closing paren + fake numeric fields!
        let evil = "777 (evil) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 99999 (x) S 42 888 888 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 54321 1000000 200 18446744073709551615\n";
        let parsed_evil = parse_proc_stat(evil).expect("evil comm stat");
        assert_eq!(parsed_evil.ppid, 42);
        assert_eq!(parsed_evil.pgid, 888);
        assert_eq!(parsed_evil.start_ticks, 54321);

        // Malformed lines rejected cleanly.
        for bad in [
            "",
            "777 (node S 1 2 3",
            "777 (node) S 1 2 3",
            "777 (node) 9 1 777 777 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 123456",
            "777 (node) S 1 777 777 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 12x 1000000",
        ] {
            assert!(parse_proc_stat(bad).is_none(), "expected None for {bad:?}");
        }
    }

    #[test]
    fn lstart_and_iso_parsers_match_ts_exact_rules() {
        assert_eq!(
            lstart_to_iso("Fri Oct  9 07:05:01 2026").as_deref(),
            Some("2026-10-09T07:05:01.000Z")
        );
        assert_eq!(
            lstart_to_iso("Thu Oct 29 13:11:05 2026").as_deref(),
            Some("2026-10-29T13:11:05.000Z")
        );
        // Wrong weekday (Oct 9 2026 is Friday, not Thursday) and invalid calendar date rejected.
        assert_eq!(lstart_to_iso("Thu Oct  9 07:05:01 2026"), None);
        assert_eq!(lstart_to_iso("Mon Feb 30 07:05:01 2026"), None);
        assert_eq!(
            unix_secs_to_iso(1796718397).as_deref(),
            Some("2026-12-08T08:26:37.000Z")
        );
        assert_eq!(
            iso_second_to_unix_secs("2026-12-08T08:26:37.000Z"),
            Some(1796718397)
        );
        assert_eq!(
            parse_proc_status_vm_rss_kb("Name:\tsh\nVmRSS:\t   150 kB\n"),
            Some(150)
        );
    }

    #[test]
    fn proof_of_absence_never_treats_provider_started_null_or_missing_records_as_proof() {
        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

        // 1. All 5 conditions satisfied -> ProvenAbsent.
        let ok = prove_run_absent(&base_absent_input(), &machine, &probe);
        assert!(ok.is_proven_absent(), "expected ProvenAbsent, got {ok:?}");

        // 2. provider_started_at IS NULL alone with unchecked worktree / host / witnesses -> NotProven!
        let null_only = RunAbsenceInput {
            run_id: 42,
            mode: RunAbsenceMode::RecoveryBeforeRedispatch,
            run_record_present: true,
            provider_started_at: None,
            witnesses: None,
            owned_subprocess_count: None,
            worktree: WorktreeAbsenceInput::Unchecked,
            host_record: HostAbsenceState::Unchecked,
            expect_host_record: false,
            grace_elapsed: true,
            run_finished_at: None,
        };
        let res = prove_run_absent(&null_only, &machine, &probe);
        assert!(!res.is_proven_absent());
        if let AbsenceProof::NotProven { blockers } = res {
            assert!(blockers.contains(&AbsenceBlocker::WitnessListUnreadable));
            assert!(blockers.contains(&AbsenceBlocker::OwnedSubprocessesUnknown));
            assert!(blockers.contains(&AbsenceBlocker::WorktreeUnchecked));
            assert!(blockers.contains(&AbsenceBlocker::HostRecordUnchecked));
        }

        // 3. Missing run record -> NotProven!
        let mut missing_run = base_absent_input();
        missing_run.run_record_present = false;
        assert_eq!(
            prove_run_absent(&missing_run, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::MissingRunRecord]
            }
        );

        // 4. Missing host record when a host was expected (witnessed/spawned phase) -> NotProven!
        let mut missing_host = base_absent_input();
        missing_host.expect_host_record = true;
        assert_eq!(
            prove_run_absent(&missing_host, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::MissingExpectedHostRecord]
            }
        );

        // 5. Untrusted/unreadable host storage -> NotProven!
        let mut untrusted_host = base_absent_input();
        untrusted_host.host_record = HostAbsenceState::UntrustedOrUnreadable {
            reason: "symlinked run-hosts dir".to_string(),
        };
        assert!(!prove_run_absent(&untrusted_host, &machine, &probe).is_proven_absent());

        // 6. Exited host with unread exit.json -> NotProven (must adopt/close out, not redispatch!).
        let mut exited_host = base_absent_input();
        exited_host.host_record = HostAbsenceState::Exited { run_id: 42 };
        assert!(!prove_run_absent(&exited_host, &machine, &probe).is_proven_absent());

        // 7. Reserved pre-spawn witness without PID -> NotProven!
        let mut reserved_witness = base_absent_input();
        reserved_witness.witnesses = Some(vec![RunProcessWitness {
            witness_id: 7,
            pid: None,
            process_group: true,
            recorded_started: None,
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert_eq!(
            prove_run_absent(&reserved_witness, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::UnsettledWitnessWithoutPid { witness_id: 7 }]
            }
        );

        // 8. Witness PID reused with mismatched start time -> ProvenAbsent in Recovery mode,
        //    but STILL blocked in strict ProcesslessClaim mode!
        probe.set_alive(
            9001,
            IdentityProvider::DarwinLibproc,
            &format!("darwin:{BOOT_A}:1796718500:0"),
        );
        let mut reused_witness = base_absent_input();
        reused_witness.witnesses = Some(vec![RunProcessWitness {
            witness_id: 9,
            pid: Some(9001),
            process_group: true,
            recorded_started: Some(format!("darwin:{BOOT_A}:1796718000:0")),
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert!(prove_run_absent(&reused_witness, &machine, &probe).is_proven_absent());

        reused_witness.mode = RunAbsenceMode::ProcesslessClaim;
        assert!(!prove_run_absent(&reused_witness, &machine, &probe).is_proven_absent());

        // 9. Witness alive with matching start identity -> NotProven!
        let mut live_witness = base_absent_input();
        live_witness.witnesses = Some(vec![RunProcessWitness {
            witness_id: 10,
            pid: Some(9001),
            process_group: true,
            recorded_started: Some(format!("darwin:{BOOT_A}:1796718500:0")),
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert!(!prove_run_absent(&live_witness, &machine, &probe).is_proven_absent());

        // 10. Grace period not elapsed -> NotProven!
        let mut young = base_absent_input();
        young.grace_elapsed = false;
        assert_eq!(
            prove_run_absent(&young, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::GracePeriodNotElapsed]
            }
        );

        // 11. Unreadable worktree occupancy -> NotProven!
        let mut bad_wt = base_absent_input();
        bad_wt.worktree = WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unreadable {
            reason: "corrupt JSON".to_string(),
        });
        assert!(!prove_run_absent(&bad_wt, &machine, &probe).is_proven_absent());
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_test_case_2() {
        // RFC 4231 Test Case 2: key = "Jefe", data = "what do ya want for nothing?"
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex_encode(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        assert!(verify_hmac_sha256_hex(
            b"Jefe",
            b"what do ya want for nothing?",
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        ));
        assert!(!verify_hmac_sha256_hex(
            b"Jefe",
            b"what do ya want for nothing?",
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3844"
        ));
    }

    #[test]
    fn exit_during_probe_race_distinguishes_esrch_from_eperm() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct RacingProbe {
            calls: AtomicUsize,
            second_absent: bool,
        }
        impl ProcessProbe for RacingProbe {
            fn exists(&self, _pid: u32) -> ProcessExistence {
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    ProcessExistence::Present
                } else if self.second_absent {
                    ProcessExistence::Absent
                } else {
                    ProcessExistence::Present
                }
            }
            fn pgid_exists(&self, _pgid: u32) -> ProcessExistence {
                ProcessExistence::Absent
            }
            fn identity(&self, _pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
                None
            }
            fn inspect(&self, _pid: u32) -> Option<ProcessInfo> {
                None
            }
            fn cwd(&self, _pid: u32) -> Option<PathBuf> {
                None
            }
            fn boot_id(&self) -> Option<String> {
                Some(BOOT_A.to_string())
            }
            fn census(&self) -> Result<Vec<ProcessInfo>, String> {
                Ok(vec![])
            }
        }

        // Exited right between exists() and identity() -> ProvenGone(NoSuchProcess).
        let exited_mid_probe = RacingProbe {
            calls: AtomicUsize::new(0),
            second_absent: true,
        };
        assert_eq!(
            verify_process_liveness(8888, &format!("proc:{BOOT_A}:100"), &exited_mid_probe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess
            }
        );

        // Still present on second check (EPERM / unreadable) -> Unknown (fail closed!).
        let still_present = RacingProbe {
            calls: AtomicUsize::new(0),
            second_absent: false,
        };
        assert!(matches!(
            verify_process_liveness(8888, &format!("proc:{BOOT_A}:100"), &still_present),
            ProcessLiveness::Unknown { .. }
        ));
    }

    #[test]
    fn group_witness_dead_leader_with_live_members_and_legacy_witness_rules() {
        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

        // 1. Group leader exited (ESRCH), but process group still has live members -> NotProven!
        probe.remove(7100);
        probe.set_pgid(7100, ProcessExistence::Present);
        let mut group_alive = base_absent_input();
        group_alive.witnesses = Some(vec![RunProcessWitness {
            witness_id: 11,
            pid: Some(7100),
            process_group: true,
            recorded_started: Some(format!("proc:{BOOT_A}:555")),
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert_eq!(
            prove_run_absent(&group_alive, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::WitnessGroupAliveOrUnknown {
                    witness_id: 11,
                    pgid: 7100,
                }]
            }
        );

        // Once the whole group is gone (ESRCH) -> ProvenAbsent.
        probe.set_pgid(7100, ProcessExistence::Absent);
        assert!(prove_run_absent(&group_alive, &machine, &probe).is_proven_absent());

        // 2. Foreign witness -> NotProven!
        let mut foreign = base_absent_input();
        foreign.witnesses = Some(vec![RunProcessWitness {
            witness_id: 12,
            pid: Some(7100),
            process_group: false,
            recorded_started: None,
            host: "other-host.local".to_string(),
            machine_id: Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string()),
            boot_id: Some(BOOT_B.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert_eq!(
            prove_run_absent(&foreign, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::ForeignWitness {
                    witness_id: 12,
                    host: "other-host.local".to_string(),
                }]
            }
        );

        // 3. Native container: empty=false blocks, empty=true clears.
        let mut container = base_absent_input();
        container.witnesses = Some(vec![RunProcessWitness {
            witness_id: 13,
            pid: None,
            process_group: true,
            recorded_started: None,
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: None,
            exited_at: None,
            container_empty: Some(false),
        }]);
        assert_eq!(
            prove_run_absent(&container, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::ContainerNotProvenEmpty { witness_id: 13 }]
            }
        );
        container.witnesses.as_mut().unwrap()[0].container_empty = Some(true);
        assert!(prove_run_absent(&container, &machine, &probe).is_proven_absent());

        // 4. Verified same-machine boot change settles a pid-less reserved witness.
        let mut boot_changed = base_absent_input();
        boot_changed.witnesses = Some(vec![RunProcessWitness {
            witness_id: 14,
            pid: None,
            process_group: true,
            recorded_started: None,
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_B.to_string()),
            observed_at: Some("2026-12-08T00:00:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        assert!(prove_run_absent(&boot_changed, &machine, &probe).is_proven_absent());

        // 5. Legacy witness (no recorded_started) with PID born strictly AFTER run finished -> ProvenAbsent;
        //    born at the same second -> NotProven!
        probe.set_alive(7200, IdentityProvider::PsIso, "2026-12-08T00:05:00.000Z");
        let mut legacy = base_absent_input();
        legacy.run_finished_at = Some("2026-12-08T00:05:00.000Z".to_string());
        legacy.witnesses = Some(vec![RunProcessWitness {
            witness_id: 15,
            pid: Some(7200),
            process_group: false,
            recorded_started: None,
            host: "workstation.local".to_string(),
            machine_id: machine.machine_id.clone(),
            boot_id: Some(BOOT_A.to_string()),
            observed_at: Some("2026-12-08T00:01:00.000Z".to_string()),
            exited_at: None,
            container_empty: None,
        }]);
        // Same second is ambiguous -> NotProven!
        assert!(!prove_run_absent(&legacy, &machine, &probe).is_proven_absent());
        // Strictly newer birth (00:05:01 > 00:05:00) -> ProvenAbsent!
        probe.set_alive(7200, IdentityProvider::PsIso, "2026-12-08T00:05:01.000Z");
        assert!(prove_run_absent(&legacy, &machine, &probe).is_proven_absent());
    }

    #[test]
    fn worktree_occupancy_and_processes_in_dirs_fail_closed_and_respect_boundaries() {
        let dir = std::env::temp_dir().join(format!("tr-wt-occ-{}", uuid::Uuid::new_v4()));
        let wt = dir.join("wt");
        let wt_sibling = dir.join("wt2");
        std::fs::create_dir_all(&wt).expect("mkdir wt");
        std::fs::create_dir_all(&wt_sibling).expect("mkdir wt2");
        let wt = std::fs::canonicalize(&wt).unwrap();
        let wt_sibling = std::fs::canonicalize(&wt_sibling).unwrap();

        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

        // Empty worktree -> Unheld.
        assert_eq!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unheld
        );

        // Live group in .standing-orders-lease -> Held even if leader exited.
        probe.set_pgid(8100, ProcessExistence::Present);
        std::fs::write(
            wt.join(WORKTREE_LEASE_MARKER),
            format!("8100 w-1 group {BOOT_A} workstation.local aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"),
        )
        .unwrap();
        assert!(matches!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Held { by: 8100, .. }
        ));

        // Boot change on same machine frees the lease marker!
        std::fs::write(
            wt.join(WORKTREE_LEASE_MARKER),
            format!("8100 w-1 group {BOOT_B} workstation.local aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"),
        )
        .unwrap();
        assert_eq!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unheld
        );

        // Corrupt .occupancy reservation -> Unreadable (fail closed!).
        let mut res_os = wt.as_os_str().to_os_string();
        res_os.push(".occupancy");
        let res_path = PathBuf::from(res_os);
        std::fs::write(&res_path, "{broken json").unwrap();
        assert!(matches!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unreadable { .. }
        ));

        // Symlink .occupancy -> Unreadable (O_NOFOLLOW rejects without following!).
        std::fs::remove_file(&res_path).unwrap();
        let decoy = dir.join("decoy.json");
        std::fs::write(&decoy, "{}").unwrap();
        std::os::unix::fs::symlink(&decoy, &res_path).unwrap();
        assert!(matches!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unreadable { .. }
        ));

        // processes_in_dirs matches wt and subdirs, never prefix-similar sibling wt2!
        probe.set_alive(8200, IdentityProvider::PsIso, "2026-12-08T00:00:00.000Z");
        probe.set_cwd(8200, wt.join("sub"));
        probe.set_alive(8201, IdentityProvider::PsIso, "2026-12-08T00:00:00.000Z");
        probe.set_cwd(8201, wt_sibling.clone());
        let found =
            processes_in_dirs(std::slice::from_ref(&wt), &probe).expect("processes_in_dirs");
        assert_eq!(found.get(&wt).cloned().unwrap_or_default(), vec![8200]);

        // Census failure fails closed (Err).
        *probe.census_error.lock().unwrap() = Some("census unreadable".to_string());
        assert!(processes_in_dirs(std::slice::from_ref(&wt), &probe).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
