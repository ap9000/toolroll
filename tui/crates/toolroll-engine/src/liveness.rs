//! Native process liveness, start-time identity, and fail-closed proof-of-absence.
//!
//! Direct kernel inspection (zero `/bin/ps` or `lsof` spawns):
//! - macOS: `libproc` (`PROC_PIDTBSDINFO`) + `sysctlbyname("kern.bootsessionuuid")`.
//! - Linux: `/proc/<pid>/stat` (parsed strictly after the last `)`) + `/proc/sys/kernel/random/boot_id`.
//! - One identity comparison path (`verify_process_liveness`), fail-closed on `pid <= 1`, `EPERM`,
//!   unknown formats, cross-provider mismatches, storage errors, and unknown durable launch phases.
//! - Census/CWD/RSS remain deferred until strict closeout consumers (`stop-proof.ts` / `run-closeout.ts`) move.

use crate::guard::constant_time_eq;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::ffi::CString;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::io::FromRawFd;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum IdentityProvider {
    Proc,
    DarwinLibproc,
    PsIso,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessExistence {
    Present,
    Absent,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GoneReason {
    NoSuchProcess,
    IdentityMismatch { recorded: String, observed: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessLiveness {
    Alive,
    ProvenGone { reason: GoneReason },
    Unknown { reason: String },
}

impl ProcessLiveness {
    pub fn is_proven_gone(&self) -> bool {
        matches!(self, ProcessLiveness::ProvenGone { .. })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessInfo {
    pub pid: u32,
    pub ppid: u32,
    pub pgid: u32,
    pub start_sec: Option<u64>,
    pub start_usec: Option<u64>,
    pub start_ticks: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessCommandLine {
    pub exec_path: Option<String>,
    pub argv: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunHostCommandExpectation<'a> {
    pub host_dir: &'a str,
    pub spec_path: &'a str,
    pub runtime_dist: &'a str,
}

pub trait ProcessProbe: Send + Sync {
    fn exists(&self, pid: u32) -> ProcessExistence;
    fn pgid_exists(&self, pgid: u32) -> ProcessExistence;
    fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String>;
    fn inspect(&self, pid: u32) -> Option<ProcessInfo>;
    fn boot_id(&self) -> Option<String>;
    fn is_zombie(&self, _pid: u32) -> bool {
        false
    }
    fn command_line(&self, _pid: u32) -> Option<ProcessCommandLine> {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcStatFields {
    pub comm: String,
    pub state: char,
    pub ppid: u32,
    pub pgid: u32,
    pub start_ticks: u64,
}

fn is_uuid_shape(s: &str, lowercase_only: bool) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else if lowercase_only {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

pub fn normalize_boot_id(raw: &str) -> Option<String> {
    let t = raw.trim();
    is_uuid_shape(t, false).then(|| t.to_ascii_lowercase())
}

pub fn parse_iso_timestamp_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() != 24 || [b[4], b[7], b[10], b[13], b[16], b[19], b[23]] != *b"--T::.Z" {
        return None;
    }
    let (year, month, day): (i64, u32, u32) = (
        s[0..4].parse().ok()?,
        s[5..7].parse().ok()?,
        s[8..10].parse().ok()?,
    );
    let (h, m, sec, ms): (u32, u32, u32, u32) = (
        s[11..13].parse().ok()?,
        s[14..16].parse().ok()?,
        s[17..19].parse().ok()?,
        s[20..23].parse().ok()?,
    );
    if !is_valid_ymd(year, month, day) || h > 23 || m > 59 || sec > 59 || ms > 999 {
        return None;
    }
    let secs = days_from_civil(year, month, day)
        .checked_mul(86_400)?
        .checked_add(i64::from(h) * 3_600 + i64::from(m) * 60 + i64::from(sec))?;
    secs.checked_mul(1_000)?.checked_add(i64::from(ms))
}

fn iso_second_to_unix_secs(s: &str) -> Option<i64> {
    s.ends_with(".000Z")
        .then(|| parse_iso_timestamp_ms(s).map(|ms| ms / 1_000))
        .flatten()
}

fn format_unix_iso(secs: i64, millis: u32) -> Option<String> {
    let (y, mo, d) = civil_from_days(secs.div_euclid(86_400));
    if !(0..=9999).contains(&y) {
        return None;
    }
    let rem = secs.rem_euclid(86_400) as u32;
    Some(format!(
        "{y:04}-{mo:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    ))
}

pub fn unix_secs_to_iso(secs: u64) -> Option<String> {
    format_unix_iso(i64::try_from(secs).ok()?, 0)
}

pub fn now_iso_utc() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format_unix_iso(dur.as_secs() as i64, dur.subsec_millis()).unwrap_or_default()
}

/// Parse `ps -o lstart=` (`LC_ALL=C`, `TZ=UTC`) to canonical ISO second, rejecting invalid dates
/// and mismatched weekdays.
pub fn lstart_to_iso(raw: &str) -> Option<String> {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let p: Vec<&str> = raw.split_whitespace().collect();
    if p.len() != 5 || !is_u64_digits(p[2], 2) || !is_u64_digits(p[4], 4) || p[4].len() != 4 {
        return None;
    }
    let weekday = DAYS.iter().position(|&d| d == p[0])? as i64;
    let month = (MONTHS.iter().position(|&m| m == p[1])? + 1) as u32;
    let (day, year): (u32, i64) = (p[2].parse().ok()?, p[4].parse().ok()?);
    let tb = p[3].as_bytes();
    if tb.len() != 8 || tb[2] != b':' || tb[5] != b':' {
        return None;
    }
    let (h, m, sec): (u32, u32, u32) = (
        p[3][0..2].parse().ok()?,
        p[3][3..5].parse().ok()?,
        p[3][6..8].parse().ok()?,
    );
    if !is_valid_ymd(year, month, day) || h > 23 || m > 59 || sec > 59 {
        return None;
    }
    if (days_from_civil(year, month, day) + 4).rem_euclid(7) != weekday {
        return None;
    }
    Some(format!(
        "{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{sec:02}.000Z"
    ))
}

fn is_valid_ymd(year: i64, month: u32, day: u32) -> bool {
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) || day == 0 {
        return false;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    day <= days[(month - 1) as usize]
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let (m, d) = (u64::from(month), u64::from(day));
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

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
    (y + i64::from(m <= 2), m as u32, d as u32)
}

fn is_u64_digits(s: &str, max_len: usize) -> bool {
    !s.is_empty() && s.len() <= max_len && s.bytes().all(|b| b.is_ascii_digit())
}

pub fn parse_identity_provider(recorded: &str) -> Option<IdentityProvider> {
    if let Some(rest) = recorded.strip_prefix("proc:") {
        let (boot, ticks) = rest.split_once(':')?;
        return (is_uuid_shape(boot, true)
            && is_u64_digits(ticks, 20)
            && ticks.parse::<u64>().is_ok())
        .then_some(IdentityProvider::Proc);
    }
    if let Some(rest) = recorded.strip_prefix("darwin:") {
        let mut it = rest.split(':');
        let (boot, sec, usec) = (it.next()?, it.next()?, it.next()?);
        return (it.next().is_none()
            && is_uuid_shape(boot, true)
            && is_u64_digits(sec, 20)
            && sec.parse::<u64>().is_ok()
            && is_u64_digits(usec, 7)
            && usec.parse::<u64>().ok().is_some_and(|u| u < 1_000_000))
        .then_some(IdentityProvider::DarwinLibproc);
    }
    (iso_second_to_unix_secs(recorded).is_some() || lstart_to_iso(recorded).is_some())
        .then_some(IdentityProvider::PsIso)
}

fn normalize_recorded_identity(recorded: &str) -> Option<(IdentityProvider, String)> {
    let provider = parse_identity_provider(recorded)?;
    let norm = match provider {
        IdentityProvider::PsIso if iso_second_to_unix_secs(recorded).is_none() => {
            lstart_to_iso(recorded)?
        }
        IdentityProvider::Proc | IdentityProvider::DarwinLibproc => {
            let mut parts = recorded.split(':');
            let kind = parts.next()?;
            let boot = parts.next()?;
            let mut identity = format!("{kind}:{boot}");
            for part in parts {
                identity.push_str(&format!(":{}", part.parse::<u64>().ok()?));
            }
            identity
        }
        IdentityProvider::PsIso => recorded.to_string(),
    };
    Some((provider, norm))
}

/// Parse Linux `/proc/<pid>/stat` after the LAST `)` so adversarial `comm` names cannot spoof fields.
pub fn parse_proc_stat(stat: &str) -> Option<ProcStatFields> {
    let (open, close) = (stat.find('(')?, stat.rfind(')')?);
    if open >= close {
        return None;
    }
    let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    if fields.len() < 20 || fields[0].len() != 1 || !is_u64_digits(fields[19], 20) {
        return None;
    }
    let state = fields[0].chars().next()?;
    if !state.is_ascii_alphabetic() {
        return None;
    }
    Some(ProcStatFields {
        comm: stat[open + 1..close].to_string(),
        state,
        ppid: fields[1].parse().ok()?,
        pgid: fields[2].parse().ok()?,
        start_ticks: fields[19].parse().ok()?,
    })
}

/// Parse a macOS `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` buffer into executable path + argv.
/// Layout: `i32 argc`, NUL-terminated `exec_path`, zero or more NUL padding bytes,
/// followed by `argc` NUL-terminated argv strings (stopping before envp).
pub fn parse_darwin_procargs2(buf: &[u8]) -> Option<ProcessCommandLine> {
    if buf.len() < 4 {
        return None;
    }
    let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
    if argc <= 0 || argc > 65_536 {
        return None;
    }
    let mut idx = 4usize;
    let exec_end = buf[idx..].iter().position(|&b| b == 0)? + idx;
    let exec_raw = std::str::from_utf8(&buf[idx..exec_end]).ok()?;
    let exec_path = (!exec_raw.is_empty()).then(|| exec_raw.to_string());
    idx = exec_end;
    while idx < buf.len() && buf[idx] == 0 {
        idx += 1;
    }
    let mut argv = Vec::with_capacity(argc as usize);
    for _ in 0..(argc as usize) {
        if idx >= buf.len() {
            return None;
        }
        let end = buf[idx..].iter().position(|&b| b == 0)? + idx;
        argv.push(String::from_utf8_lossy(&buf[idx..end]).into_owned());
        idx = end + 1;
    }
    Some(ProcessCommandLine { exec_path, argv })
}

/// Parse a Linux `/proc/<pid>/cmdline` buffer (NUL-separated argv strings).
pub fn parse_linux_proc_cmdline(buf: &[u8]) -> Vec<String> {
    let trimmed = buf.strip_suffix(&[0]).unwrap_or(buf);
    if trimmed.is_empty() {
        return Vec::new();
    }
    trimmed
        .split(|&b| b == 0)
        .map(|part| String::from_utf8_lossy(part).into_owned())
        .collect()
}

fn paths_equal_or_canonical(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn is_run_host_executable(path: &str) -> bool {
    let Some(name) = Path::new(path).file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    if matches!(lower.as_str(), "node" | "nodejs" | "electron" | "toolroll") {
        return true;
    }
    lower.strip_prefix("node").is_some_and(|rest| {
        !rest.is_empty()
            && rest
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-' | b'_'))
    })
}

/// Verify that a process's observed executable + argv is the Toolroll `internal run-host`
/// program launched for this exact run (`host_dir`, `spec_path`, and `runtime_dist`).
pub fn matches_run_host_command(
    cmd: &ProcessCommandLine,
    expected: &RunHostCommandExpectation<'_>,
) -> bool {
    if cmd.argv.len() < 5 {
        return false;
    }
    if !is_run_host_executable(&cmd.argv[0]) {
        return false;
    }
    if let Some(ref exec) = cmd.exec_path {
        if !is_run_host_executable(exec) {
            return false;
        }
    }
    let tail_len = if cmd.argv.last().map(String::as_str) == Some("--gate") {
        5
    } else {
        4
    };
    if cmd.argv.len() <= tail_len {
        return false;
    }
    let subcmd_idx = cmd.argv.len() - tail_len;
    if cmd.argv[subcmd_idx] != "internal"
        || cmd.argv[subcmd_idx + 1] != "run-host"
        || cmd.argv[subcmd_idx + 2] != "--spec"
    {
        return false;
    }
    let observed_spec = &cmd.argv[subcmd_idx + 3];
    if Path::new(observed_spec)
        .file_name()
        .and_then(|n| n.to_str())
        != Some("spec.json")
    {
        return false;
    }
    if !paths_equal_or_canonical(observed_spec, expected.spec_path) {
        return false;
    }
    let Some(observed_parent) = Path::new(observed_spec).parent().and_then(|p| p.to_str()) else {
        return false;
    };
    if !paths_equal_or_canonical(observed_parent, expected.host_dir) {
        return false;
    }
    if subcmd_idx == 1 {
        let exec_name = cmd.exec_path.as_deref().unwrap_or(&cmd.argv[0]);
        return Path::new(exec_name)
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("toolroll"));
    }
    let entry = &cmd.argv[subcmd_idx - 1];
    let Some(entry_name) = Path::new(entry).file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    if !matches!(
        entry_name,
        "cli.js" | "cli.ts" | "cli.mjs" | "cli.cjs" | "bin.js"
    ) {
        return false;
    }
    if entry_name != "cli.ts" && !expected.runtime_dist.is_empty() {
        let Some(entry_parent) = Path::new(entry).parent().and_then(|p| p.to_str()) else {
            return false;
        };
        if !paths_equal_or_canonical(entry_parent, expected.runtime_dist) {
            return false;
        }
    }
    let flags = &cmd.argv[1..subcmd_idx - 1];
    match flags {
        [] => true,
        [flag, value] if flag == "--import" && value.contains("tsx") => true,
        [single] if single.starts_with("--import=") && single.contains("tsx") => true,
        _ => false,
    }
}

fn verify_process_liveness_inner(
    pid: u32,
    recorded_started: &str,
    expected_host: Option<&RunHostCommandExpectation<'_>>,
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
                reason: format!("pid {pid} existence unreadable"),
            };
        }
        ProcessExistence::Present => {}
    }
    let Some((provider, expected)) = normalize_recorded_identity(recorded_started) else {
        return ProcessLiveness::Unknown {
            reason: "unknown start identity format".to_string(),
        };
    };
    let Some(observed) = probe.identity(pid, Some(provider)) else {
        return if probe.exists(pid) == ProcessExistence::Absent || probe.is_zombie(pid) {
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess,
            }
        } else {
            ProcessLiveness::Unknown {
                reason: format!("{provider:?} identity unreadable for {pid}"),
            }
        };
    };
    if probe.is_zombie(pid) {
        return ProcessLiveness::ProvenGone {
            reason: GoneReason::NoSuchProcess,
        };
    }
    let Some((observed_provider, observed)) = normalize_recorded_identity(&observed) else {
        return ProcessLiveness::Unknown {
            reason: "invalid observed birth identity".into(),
        };
    };
    if observed_provider != provider {
        return ProcessLiveness::Unknown {
            reason: "incompatible birth identity".into(),
        };
    }
    if observed != expected {
        return ProcessLiveness::ProvenGone {
            reason: GoneReason::IdentityMismatch {
                recorded: expected,
                observed,
            },
        };
    }
    if provider == IdentityProvider::PsIso {
        let Some(host_expectation) = expected_host else {
            return ProcessLiveness::Unknown {
                reason: "second-resolution identity is ambiguous".into(),
            };
        };
        return match probe.command_line(pid) {
            Some(cmd) if matches_run_host_command(&cmd, host_expectation) => ProcessLiveness::Alive,
            Some(_) => ProcessLiveness::Unknown {
                reason: "second-resolution identity matched a process that is not this run's host"
                    .into(),
            },
            None => ProcessLiveness::Unknown {
                reason: "second-resolution identity could not verify run-host command line".into(),
            },
        };
    }
    ProcessLiveness::Alive
}

/// Single fail-closed process identity comparison path.
/// Without run-host command corroboration, a second-resolution `PsIso` match is always `Unknown`
/// (never `Alive`) so same-second PID reuse cannot misidentify an unrelated process.
pub fn verify_process_liveness(
    pid: u32,
    recorded_started: &str,
    probe: &dyn ProcessProbe,
) -> ProcessLiveness {
    verify_process_liveness_inner(pid, recorded_started, None, probe)
}

/// Run-host-aware liveness verification: accepts a legacy second-resolution `PsIso` match as
/// `Alive` ONLY when the matched process's executable and argv also match this exact run's
/// `internal run-host --spec <hostDir>/spec.json` launch; otherwise fails closed as `Unknown`.
pub fn verify_run_host_liveness(
    pid: u32,
    recorded_started: &str,
    expected_host: &RunHostCommandExpectation<'_>,
    probe: &dyn ProcessProbe,
) -> ProcessLiveness {
    verify_process_liveness_inner(pid, recorded_started, Some(expected_host), probe)
}

// ---- Native OS ProcessProbe (macOS libproc + Linux /proc) ------------------

#[derive(Debug, Default, Clone, Copy)]
pub struct NativeProcessProbe;

fn kill_probe(target: libc::pid_t) -> ProcessExistence {
    if unsafe { libc::kill(target, 0) } == 0 {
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

    pub fn boot_id() -> Option<String> {
        let mut buf = [0u8; 64];
        let mut len = buf.len();
        let rc = unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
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
        normalize_boot_id(std::str::from_utf8(&slice[..end]).ok()?)
    }

    pub fn inspect(pid: u32) -> Option<ProcessInfo> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                pid as libc::c_int,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                expected,
            )
        };
        // A macOS zombie (`SZOMB`) has already exited; `proc_pidinfo` typically fails on it,
        // and if it ever succeeds we still treat it as gone via `is_zombie`.
        (ret >= expected && info.pbi_status != libc::SZOMB).then_some(ProcessInfo {
            pid: info.pbi_pid,
            ppid: info.pbi_ppid,
            pgid: info.pbi_pgid,
            start_sec: Some(info.pbi_start_tvsec),
            start_usec: Some(info.pbi_start_tvusec),
            start_ticks: None,
        })
    }

    pub fn is_zombie(pid: u32) -> bool {
        #[cfg(target_pointer_width = "64")]
        {
            if pid <= 1 || pid > i32::MAX as u32 {
                return false;
            }
            // Frozen 64-bit Darwin `struct kinfo_proc` ABI (`<sys/sysctl.h>` / `<sys/proc.h>`):
            // sizeof(struct kinfo_proc) == 648, offsetof(kp_proc.p_stat) == 36,
            // offsetof(kp_proc.p_pid) == 40, SZOMB == 5. Exact size + p_pid match fail closed.
            const KINFO_PROC_SIZE: usize = 648;
            const P_STAT_OFFSET: usize = 36;
            const P_PID_OFFSET: usize = 40;
            const DARWIN_SZOMB: u8 = 5;

            let mut mib = [
                libc::CTL_KERN,
                libc::KERN_PROC,
                libc::KERN_PROC_PID,
                pid as libc::c_int,
            ];
            let mut buf = [0u8; KINFO_PROC_SIZE];
            let mut size = buf.len();
            let rc = unsafe {
                libc::sysctl(
                    mib.as_mut_ptr(),
                    mib.len() as libc::c_uint,
                    buf.as_mut_ptr().cast(),
                    &mut size,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if rc != 0 || size != KINFO_PROC_SIZE {
                return false;
            }
            let p_pid = libc::pid_t::from_ne_bytes([
                buf[P_PID_OFFSET],
                buf[P_PID_OFFSET + 1],
                buf[P_PID_OFFSET + 2],
                buf[P_PID_OFFSET + 3],
            ]);
            p_pid == pid as libc::pid_t && buf[P_STAT_OFFSET] == DARWIN_SZOMB
        }
        #[cfg(not(target_pointer_width = "64"))]
        {
            let _ = pid;
            false
        }
    }

    pub fn identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        match provider {
            Some(IdentityProvider::Proc) => None,
            Some(IdentityProvider::PsIso) => unix_secs_to_iso(inspect(pid)?.start_sec?),
            Some(IdentityProvider::DarwinLibproc) | None => {
                let info = inspect(pid)?;
                let (sec, usec) = (info.start_sec?, info.start_usec?);
                if usec >= 1_000_000 {
                    return None;
                }
                Some(format!("darwin:{}:{sec}:{usec}", boot_id()?))
            }
        }
    }

    pub fn compat_identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        identity(pid, provider)
    }

    pub fn boot_source() -> Option<&'static str> {
        Some("darwin-bootsessionuuid")
    }

    pub fn command_line(pid: u32) -> Option<ProcessCommandLine> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        let mut argmax: libc::c_int = 0;
        let mut argmax_len = std::mem::size_of::<libc::c_int>();
        let mut argmax_mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
        let cap = if unsafe {
            libc::sysctl(
                argmax_mib.as_mut_ptr(),
                argmax_mib.len() as libc::c_uint,
                (&mut argmax as *mut libc::c_int).cast(),
                &mut argmax_len,
                std::ptr::null_mut(),
                0,
            )
        } == 0
            && argmax > 0
        {
            (argmax as usize).clamp(65_536, 1_048_576)
        } else {
            262_144
        };
        let mut buf = vec![0u8; cap];
        let mut size = buf.len();
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
        let rc = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc != 0 || size < 4 {
            return None;
        }
        parse_darwin_procargs2(&buf[..size.min(buf.len())])
    }

    pub fn group_pids(pgid: u32) -> Option<Vec<u32>> {
        if pgid == 0 || pgid > i32::MAX as u32 {
            return None;
        }
        let mut cap = 64usize;
        for _ in 0..4 {
            let mut buf = vec![0 as libc::pid_t; cap];
            let byte_cap = (cap * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
            // On macOS, `proc_listpgrppids` returns the NUMBER OF PIDs (not bytes), or -1 on error.
            let num_pids = unsafe {
                libc::proc_listpgrppids(pgid as libc::pid_t, buf.as_mut_ptr().cast(), byte_cap)
            };
            if num_pids < 0 {
                return None;
            }
            let count = (num_pids as usize).min(cap);
            if count < cap || cap >= 65_536 {
                return Some(
                    buf.into_iter()
                        .take(count)
                        .filter_map(|p| u32::try_from(p).ok().filter(|&v| v > 0))
                        .collect(),
                );
            }
            cap *= 4;
        }
        None
    }

    pub fn process_group_rss_bytes(pgid: u32) -> Option<u64> {
        let pids = group_pids(pgid)?;
        let mut total = 0u64;
        let expected = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        for pid in pids {
            let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
            let ret = unsafe {
                libc::proc_pidinfo(
                    pid as libc::c_int,
                    libc::PROC_PIDTASKINFO,
                    0,
                    (&mut info as *mut libc::proc_taskinfo).cast(),
                    expected,
                )
            };
            if ret >= expected {
                total = total.saturating_add(info.pti_resident_size);
            }
        }
        Some(total)
    }

    pub fn os_machine_id_and_hosts() -> (Option<String>, Vec<String>) {
        use std::process::Command;
        let run_tool = |bin: &str, args: &[&str]| -> Option<String> {
            let out = Command::new(bin)
                .args(args)
                .env_clear()
                .env("PATH", "/usr/bin:/bin:/usr/sbin")
                .output()
                .ok()?;
            out.status
                .success()
                .then(|| String::from_utf8(out.stdout).ok())
                .flatten()
        };
        let machine_id = run_tool("/usr/sbin/ioreg", &["-rd1", "-c", "IOPlatformExpertDevice"])
            .and_then(|out| parse_darwin_platform_uuid(&out))
            .map(|raw| hash_machine_id("darwin-platform-uuid", &raw));
        let mut hosts = Vec::new();
        const PREFS: &str = "/Library/Preferences/SystemConfiguration/preferences.plist";
        let valid_host = |s: &str| {
            !s.is_empty()
                && s.len() <= 253
                && s.as_bytes()[0].is_ascii_alphanumeric()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        };
        let extract_xml_string = |xml: &str, key: &str| -> Option<String> {
            let needle = format!("<key>{key}</key>");
            let after_key = xml.split_once(&needle)?.1.trim_start();
            let after_open = after_key.strip_prefix("<string>")?;
            let value = after_open.split_once("</string>")?.0.trim();
            (!value.is_empty()).then(|| value.to_string())
        };
        // Fast path: standard macOS preferences.plist is UTF-8 XML; parse directly to avoid two
        // extra `/usr/bin/plutil` subprocess spawns on every engine boot. Fall back to `plutil`
        // only when the file is binary or unreadable as XML.
        let xml_prefs = std::fs::read_to_string(PREFS)
            .ok()
            .filter(|s| s.contains("<plist"));
        let host_name = xml_prefs
            .as_deref()
            .and_then(|xml| extract_xml_string(xml, "HostName"))
            .or_else(|| {
                if xml_prefs.is_some() {
                    return None;
                }
                run_tool(
                    "/usr/bin/plutil",
                    &[
                        "-extract",
                        "System.System.HostName",
                        "raw",
                        "-o",
                        "-",
                        PREFS,
                    ],
                )
            });
        if let Some(h) = host_name {
            let t = h.trim();
            if valid_host(t) {
                hosts.push(t.to_string());
            }
        }
        let local_host = xml_prefs
            .as_deref()
            .and_then(|xml| extract_xml_string(xml, "LocalHostName"))
            .or_else(|| {
                if xml_prefs.is_some() {
                    return None;
                }
                run_tool(
                    "/usr/bin/plutil",
                    &[
                        "-extract",
                        "System.Network.HostNames.LocalHostName",
                        "raw",
                        "-o",
                        "-",
                        PREFS,
                    ],
                )
            });
        if let Some(local) = local_host {
            let t = local.trim();
            if valid_host(t) && !t.contains('.') {
                hosts.push(format!("{t}.local"));
            }
        }
        (machine_id, hosts)
    }
}

#[cfg(target_os = "linux")]
mod native_os {
    use super::*;

    pub fn boot_id() -> Option<String> {
        normalize_boot_id(&std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?)
    }

    pub fn inspect(pid: u32) -> Option<ProcessInfo> {
        if pid == 0 || pid > i32::MAX as u32 {
            return None;
        }
        let s = parse_proc_stat(&std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?)?;
        if matches!(s.state, 'Z' | 'X') {
            return None;
        }
        Some(ProcessInfo {
            pid,
            ppid: s.ppid,
            pgid: s.pgid,
            start_sec: None,
            start_usec: None,
            start_ticks: Some(s.start_ticks),
        })
    }

    pub fn is_zombie(pid: u32) -> bool {
        if pid <= 1 || pid > i32::MAX as u32 {
            return false;
        }
        std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .ok()
            .and_then(|raw| parse_proc_stat(&raw))
            .is_some_and(|s| matches!(s.state, 'Z' | 'X'))
    }

    fn boot_time_secs() -> Option<u64> {
        let stat = std::fs::read_to_string("/proc/stat").ok()?;
        for line in stat.lines() {
            if let Some(rest) = line.strip_prefix("btime ") {
                if let Ok(v) = rest.trim().parse::<u64>() {
                    return Some(v);
                }
            }
        }
        None
    }

    fn clk_tck() -> Option<u64> {
        let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        (hz > 0).then_some(hz as u64)
    }

    pub fn identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        match provider {
            Some(IdentityProvider::DarwinLibproc) => None,
            Some(IdentityProvider::PsIso) => {
                let start_ticks = inspect(pid)?.start_ticks?;
                let btime = boot_time_secs()?;
                let hz = clk_tck()?;
                unix_secs_to_iso(btime.checked_add(start_ticks / hz)?)
            }
            Some(IdentityProvider::Proc) | None => Some(format!(
                "proc:{}:{}",
                boot_id()?,
                inspect(pid)?.start_ticks?
            )),
        }
    }

    pub fn compat_identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        identity(pid, provider)
    }

    pub fn boot_source() -> Option<&'static str> {
        Some("linux-boot-id")
    }

    pub fn command_line(pid: u32) -> Option<ProcessCommandLine> {
        if pid <= 1 || pid > i32::MAX as u32 {
            return None;
        }
        let raw = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
        let argv = parse_linux_proc_cmdline(&raw);
        if argv.is_empty() {
            return None;
        }
        let exec_path = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .and_then(|p| p.to_str().map(String::from));
        Some(ProcessCommandLine { exec_path, argv })
    }

    pub fn group_pids(pgid: u32) -> Option<Vec<u32>> {
        if pgid == 0 || pgid > i32::MAX as u32 {
            return None;
        }
        let entries = std::fs::read_dir("/proc").ok()?;
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|s| s.parse::<u32>().ok())
                .filter(|&p| p > 0)
            else {
                continue;
            };
            if let Ok(raw) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
                if parse_proc_stat(&raw).is_some_and(|f| f.pgid == pgid) {
                    out.push(pid);
                }
            }
        }
        Some(out)
    }

    pub fn process_group_rss_bytes(pgid: u32) -> Option<u64> {
        let pids = group_pids(pgid)?;
        let mut kb = 0u64;
        for pid in pids {
            if let Ok(status) = std::fs::read_to_string(format!("/proc/{pid}/status")) {
                if let Some(v) = parse_vm_rss_kb(&status) {
                    kb = kb.saturating_add(v);
                }
            }
        }
        Some(kb.saturating_mul(1024))
    }

    pub fn os_machine_id_and_hosts() -> (Option<String>, Vec<String>) {
        if Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists() {
            return (None, Vec::new());
        }
        for path in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
            if let Ok(raw) = std::fs::read_to_string(path) {
                let t = raw.trim();
                if t.len() == 32
                    && t.bytes().all(|b| b.is_ascii_hexdigit())
                    && !t.bytes().all(|b| b == b'0')
                {
                    return (Some(hash_machine_id("linux-machine-id", t)), Vec::new());
                }
                return (None, Vec::new());
            }
        }
        (None, Vec::new())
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
    pub fn is_zombie(_pid: u32) -> bool {
        false
    }
    pub fn identity(_pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
        None
    }
    pub fn compat_identity(_pid: u32, _provider: Option<IdentityProvider>) -> Option<String> {
        None
    }
    pub fn boot_source() -> Option<&'static str> {
        None
    }
    pub fn command_line(_pid: u32) -> Option<ProcessCommandLine> {
        None
    }
    pub fn group_pids(_pgid: u32) -> Option<Vec<u32>> {
        None
    }
    pub fn process_group_rss_bytes(_pgid: u32) -> Option<u64> {
        None
    }
    pub fn os_machine_id_and_hosts() -> (Option<String>, Vec<String>) {
        (None, Vec::new())
    }
}

impl ProcessProbe for NativeProcessProbe {
    fn exists(&self, pid: u32) -> ProcessExistence {
        if pid <= 1 || pid > i32::MAX as u32 {
            ProcessExistence::Unknown
        } else {
            kill_probe(pid as libc::pid_t)
        }
    }
    fn pgid_exists(&self, pgid: u32) -> ProcessExistence {
        if pgid <= 1 || pgid > i32::MAX as u32 {
            ProcessExistence::Unknown
        } else {
            kill_probe(-(pgid as libc::pid_t))
        }
    }
    fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        native_os::identity(pid, provider)
    }
    fn inspect(&self, pid: u32) -> Option<ProcessInfo> {
        native_os::inspect(pid)
    }
    fn boot_id(&self) -> Option<String> {
        native_os::boot_id()
    }
    fn is_zombie(&self, pid: u32) -> bool {
        native_os::is_zombie(pid)
    }
    fn command_line(&self, pid: u32) -> Option<ProcessCommandLine> {
        native_os::command_line(pid)
    }
}

pub fn compat_process_identity(pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
    native_os::compat_identity(pid, provider)
}

pub fn native_boot_source() -> Option<&'static str> {
    native_os::boot_source()
}

pub fn native_process_group_rss_bytes(pgid: u32) -> Option<u64> {
    native_os::process_group_rss_bytes(pgid)
}

#[allow(dead_code)]
fn parse_vm_rss_kb(status: &str) -> Option<u64> {
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmRSS:") {
            let trimmed = rest.trim();
            if let Some(num) = trimmed.strip_suffix(" kB") {
                return num.trim().parse::<u64>().ok();
            }
        }
    }
    None
}

#[allow(dead_code)]
fn parse_darwin_platform_uuid(ioreg_output: &str) -> Option<String> {
    let idx = ioreg_output.find("\"IOPlatformUUID\"")?;
    let after_key = &ioreg_output[idx + "\"IOPlatformUUID\"".len()..];
    let eq = after_key.find('=')?;
    let after_eq = after_key[eq + 1..].trim_start();
    let quoted = after_eq.strip_prefix('"')?;
    let end = quoted.find('"')?;
    normalize_boot_id(&quoted[..end])
}

pub fn hash_machine_id(source: &str, raw: &str) -> String {
    let payload = format!(
        "toolroll machine identity v1\0{source}\0{}",
        raw.trim().to_ascii_lowercase()
    );
    hex_encode(&Sha256::digest(payload.as_bytes()))[..32].to_string()
}

pub fn os_hostname() -> Option<String> {
    let mut buf = [0u8; 256];
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    let s = std::str::from_utf8(&buf[..end]).ok()?.trim();
    (!s.is_empty()).then(|| s.to_string())
}

pub fn machine_context_from_os(extra_hosts: Vec<String>) -> MachineContext {
    let (machine_id, configured_hosts) = native_os::os_machine_id_and_hosts();
    let mut hosts = Vec::new();
    let mut push_unique = |h: String| {
        if !h.is_empty() && !hosts.contains(&h) {
            hosts.push(h);
        }
    };
    if let Some(h) = os_hostname() {
        push_unique(h);
    }
    for h in configured_hosts {
        push_unique(h);
    }
    if machine_id.is_some() {
        for h in extra_hosts {
            push_unique(h);
        }
    }
    MachineContext {
        machine_id,
        hosts,
        current_pid: std::process::id(),
    }
}

pub const REUSED_GROUP_AFTER_MS: i64 = 10 * 60_000;

/// Pure evaluation of whether a recorded group's PGID is now held solely by processes born strictly
/// after `max(observed, min(exited, finished))` once the run has been finished for >= 10 minutes.
pub fn group_taken_since_exit_from_births(
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    exited_at: Option<&str>,
    now_ms: i64,
    member_start_secs: &[Option<u64>],
) -> bool {
    let (Some(obs), Some(fin), Some(exited)) = (
        observed_at.and_then(parse_iso_timestamp_ms),
        finished_at.and_then(parse_iso_timestamp_ms),
        exited_at.and_then(parse_iso_timestamp_ms),
    ) else {
        return false;
    };
    if now_ms - fin < REUSED_GROUP_AFTER_MS || member_start_secs.is_empty() {
        return false;
    }
    let since = obs.max(exited.min(fin));
    member_start_secs.iter().all(|start_opt| {
        start_opt
            .and_then(|s| i64::try_from(s).ok()?.checked_mul(1_000))
            .is_some_and(|born_ms| born_ms <= now_ms && born_ms > since)
    })
}

/// Native macOS-only check (zero `/bin/ps` spawn): returns true iff the saved PID or PGID is proven
/// to now belong to newer process(es) born after the historical witness ended.
pub fn darwin_proven_reused(
    pid: u32,
    _group: bool,
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    _exited_at: Option<&str>,
    probe: &dyn ProcessProbe,
) -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    // Darwin's forkproc excludes existing PIDs, PGIDs, and session IDs under proc_list_lock, so
    // a proven newer process whose PID equals the saved PGID is a kernel-backed discontinuity
    // proof that the old group ceased to exist before allocation. Arbitrary group members' births
    // are NOT used (continuous membership turnover never produces a new process with PID == PGID).
    proven_newer_birth_at(pid, observed_at, finished_at, now_ms, probe)
}

pub fn process_may_be_alive_native(
    pid: u32,
    group: bool,
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    exited_at: Option<&str>,
    probe: &dyn ProcessProbe,
) -> bool {
    if !group && exited_at.is_some() {
        return false;
    }
    if pid == 0 || pid > i32::MAX as u32 {
        return true;
    }
    if group {
        match probe.pgid_exists(pid) {
            ProcessExistence::Absent => {}
            ProcessExistence::Present => {
                return !darwin_proven_reused(
                    pid,
                    true,
                    observed_at,
                    finished_at,
                    exited_at,
                    probe,
                );
            }
            ProcessExistence::Unknown => return true,
        }
    }
    match probe.exists(pid) {
        ProcessExistence::Absent => false,
        ProcessExistence::Present => {
            !darwin_proven_reused(pid, false, observed_at, finished_at, exited_at, probe)
        }
        ProcessExistence::Unknown => true,
    }
}

// ---- Machine, Boot & Worktree Occupancy ------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineContext {
    pub machine_id: Option<String>,
    pub hosts: Vec<String>,
    pub current_pid: u32,
}

impl MachineContext {
    pub fn is_this_machine(&self, host: &str, machine_id: Option<&str>) -> bool {
        machine_id.map_or_else(
            || self.hosts.iter().any(|h| h == host),
            |id| self.machine_id.as_deref() == Some(id),
        )
    }
}

pub fn proven_dead_by_boot_change(
    witness_host: &str,
    witness_boot_id: Option<&str>,
    witness_machine_id: Option<&str>,
    machine: &MachineContext,
    current_boot_id: Option<&str>,
) -> bool {
    machine.is_this_machine(witness_host, witness_machine_id)
        && matches!(
            (
                witness_boot_id.and_then(normalize_boot_id),
                current_boot_id.and_then(normalize_boot_id)
            ),
            (Some(seen), Some(now)) if seen != now
        )
}

pub const WORKTREE_LEASE_MARKER: &str = ".standing-orders-lease";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeOccupancy {
    Unheld,
    Held { by: u32, reason: String },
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

fn read_regular_at(
    dir: &Path,
    name: &str,
    max_bytes: usize,
    missing_allowed: bool,
) -> Result<Option<String>, String> {
    let c_dir = CString::new(dir.as_os_str().as_bytes()).map_err(|_| "NUL in dir".to_string())?;
    let dir_fd = unsafe {
        libc::open(
            c_dir.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if dir_fd < 0 {
        let e = std::io::Error::last_os_error();
        if missing_allowed && e.kind() == std::io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(format!("open dir: {e}"));
    }
    let _dir = unsafe { std::fs::File::from_raw_fd(dir_fd) };
    let c_name = CString::new(name.as_bytes()).map_err(|_| "NUL in name".to_string())?;
    let fd = unsafe {
        libc::openat(
            dir_fd,
            c_name.as_ptr(),
            libc::O_RDONLY | libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        let e = std::io::Error::last_os_error();
        return (e.kind() == std::io::ErrorKind::NotFound)
            .then_some(None)
            .ok_or_else(|| format!("openat {name}: {e}"));
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(format!("{name} is not a regular file"));
    }
    let mut buf = Vec::new();
    (&mut file)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read {name}: {e}"))?;
    if buf.len() > max_bytes {
        return Err(format!("{name} exceeds max size"));
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|_| format!("{name} is not UTF-8"))
}

pub fn check_worktree_occupancy(
    worktree: &Path,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> WorktreeOccupancy {
    inspect_worktree_occupancy(worktree, machine, probe, false)
}

pub fn inspect_worktree_occupancy(
    worktree: &Path,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
    missing_allowed: bool,
) -> WorktreeOccupancy {
    let (Some(parent), Some(base)) = (
        worktree.parent(),
        worktree.file_name().and_then(|n| n.to_str()),
    ) else {
        return WorktreeOccupancy::Unreadable {
            reason: "invalid worktree path".to_string(),
        };
    };
    let cur_boot = probe.boot_id();
    match read_regular_at(
        parent,
        &format!("{base}.occupancy"),
        16 * 1024,
        missing_allowed,
    ) {
        Ok(Some(raw)) => {
            let Ok(r) = serde_json::from_str::<WorktreeReservation>(&raw) else {
                return WorktreeOccupancy::Unreadable {
                    reason: "malformed reservation JSON".to_string(),
                };
            };
            if r.pid <= 0 || r.pid > i64::from(i32::MAX) || r.token.is_empty() {
                return WorktreeOccupancy::Unreadable {
                    reason: "invalid reservation fields".to_string(),
                };
            }
            let pid = r.pid as u32;
            if !machine.is_this_machine(&r.host, r.machine_id.as_deref()) {
                return WorktreeOccupancy::Held {
                    by: pid,
                    reason: format!("foreign machine {}", r.host),
                };
            }
            let dead = proven_dead_by_boot_change(
                &r.host,
                r.boot_id.as_deref(),
                r.machine_id.as_deref(),
                machine,
                cur_boot.as_deref(),
            );
            if pid != machine.current_pid && !dead && probe.exists(pid) != ProcessExistence::Absent
            {
                return WorktreeOccupancy::Held {
                    by: pid,
                    reason: format!("reserved by pid {pid}"),
                };
            }
        }
        Ok(None) => {}
        Err(reason) => return WorktreeOccupancy::Unreadable { reason },
    }
    let raw = match read_regular_at(worktree, WORKTREE_LEASE_MARKER, 4 * 1024, missing_allowed) {
        Ok(Some(r)) => r,
        Ok(None) => return WorktreeOccupancy::Unheld,
        Err(reason) => return WorktreeOccupancy::Unreadable { reason },
    };
    let parts: Vec<&str> = raw.split_whitespace().collect();
    let Some(pid) = parts
        .first()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&p| p > 1 && p <= i32::MAX as u32)
    else {
        return WorktreeOccupancy::Unreadable {
            reason: "invalid lease marker pid".to_string(),
        };
    };
    let is_group = match parts.get(2).copied() {
        Some("group") => true,
        None | Some("process") => false,
        _ => {
            return WorktreeOccupancy::Unreadable {
                reason: "unrecognized lease marker process kind".into(),
            }
        }
    };
    if let Some(host) = parts.get(4).copied() {
        let mid = parts.get(5).copied().filter(|&m| m != "unknown");
        if !machine.is_this_machine(host, mid) {
            return WorktreeOccupancy::Held {
                by: pid,
                reason: format!("foreign lease {host}"),
            };
        }
        if proven_dead_by_boot_change(
            host,
            parts.get(3).copied(),
            mid,
            machine,
            cur_boot.as_deref(),
        ) {
            return WorktreeOccupancy::Unheld;
        }
    }
    if pid == machine.current_pid && !is_group {
        return WorktreeOccupancy::Unheld;
    }
    if (is_group && probe.pgid_exists(pid) != ProcessExistence::Absent)
        || probe.exists(pid) != ProcessExistence::Absent
    {
        return WorktreeOccupancy::Held {
            by: pid,
            reason: format!("owner {pid} present or unknown"),
        };
    }
    WorktreeOccupancy::Unheld
}

// ---- 5-Condition Proof-of-Absence (plan-v3 §2.6) ---------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RunAbsenceMode {
    ProcesslessClaim,
    RecoveryBeforeRedispatch,
}

/// Durable launch phase from engine-owned DB state. Only `BeforeHostSpawn` allows `NoPointer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum DurableLaunchPhase {
    BeforeHostSpawn,
    HostLaunchStarted,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunProcessWitness {
    pub witness_id: i64,
    pub pid: Option<u32>,
    pub process_group: bool,
    pub recorded_started: Option<String>,
    pub host: String,
    pub machine_id: Option<String>,
    pub boot_id: Option<String>,
    pub observed_at: Option<String>,
    pub exited_at: Option<String>,
    pub container_empty: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostAbsenceState {
    Alive { pid: u32 },
    Exited { run_id: i64 },
    UnsupportedVersion { message: String },
    StorageError { reason: String },
    Crashed { pid: u32, reason: String },
    NoPointer,
    Unchecked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeAbsenceInput {
    NoWorktree,
    Checked(WorktreeOccupancy),
    Unchecked,
}

/// Engine-assembled inputs (intentionally NOT `Deserialize`).
#[derive(Debug, Clone)]
pub struct RunAbsenceInput {
    pub run_id: i64,
    pub mode: RunAbsenceMode,
    pub run_record_present: bool,
    pub provider_started_at: Option<String>,
    pub witnesses: Option<Vec<RunProcessWitness>>,
    pub owned_subprocess_count: Option<usize>,
    pub worktree: WorktreeAbsenceInput,
    pub host_record: HostAbsenceState,
    pub launch_phase: DurableLaunchPhase,
    pub grace_elapsed: bool,
    pub run_finished_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "kebab-case")]
pub enum AbsenceBlocker {
    EngineStateUnavailable,
    StateChangedDuringProof,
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
    HostStorageError {
        reason: String,
    },
    MissingHostPointer {
        phase: DurableLaunchPhase,
    },
    GracePeriodNotElapsed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AbsenceEvidence {
    pub run_id: i64,
    pub mode: RunAbsenceMode,
    pub witnesses_checked: usize,
    pub host_state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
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

pub fn prove_run_absent(
    input: &RunAbsenceInput,
    machine: &MachineContext,
    probe: &dyn ProcessProbe,
) -> AbsenceProof {
    let mut blockers = Vec::new();
    if !input.run_record_present {
        blockers.push(AbsenceBlocker::MissingRunRecord);
    }
    if let Some(ref s) = input.provider_started_at {
        blockers.push(AbsenceBlocker::ProviderStarted {
            started_at: s.clone(),
        });
    }
    let mut witnesses_checked = 0;
    match &input.witnesses {
        None => blockers.push(AbsenceBlocker::WitnessListUnreadable),
        Some(list) => {
            witnesses_checked = list.len();
            if input.mode == RunAbsenceMode::ProcesslessClaim && !list.is_empty() {
                blockers.push(AbsenceBlocker::ProcesslessRunHasWitnesses { count: list.len() });
            } else {
                let cur_boot = probe.boot_id();
                for w in list {
                    check_witness_absent(
                        w,
                        machine,
                        cur_boot.as_deref(),
                        input.run_finished_at.as_deref(),
                        probe,
                        &mut blockers,
                    );
                }
            }
        }
    }
    match input.owned_subprocess_count {
        None => blockers.push(AbsenceBlocker::OwnedSubprocessesUnknown),
        Some(0) => {}
        Some(count) => blockers.push(AbsenceBlocker::OwnedSubprocessesActive { count }),
    }
    match &input.worktree {
        WorktreeAbsenceInput::NoWorktree
        | WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unheld) => {}
        WorktreeAbsenceInput::Unchecked => blockers.push(AbsenceBlocker::WorktreeUnchecked),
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
        HostAbsenceState::StorageError { reason } => {
            blockers.push(AbsenceBlocker::HostStorageError {
                reason: reason.clone(),
            });
            "storage-error"
        }
        HostAbsenceState::NoPointer => {
            if input.launch_phase != DurableLaunchPhase::BeforeHostSpawn {
                blockers.push(AbsenceBlocker::MissingHostPointer {
                    phase: input.launch_phase,
                });
            }
            "no-pointer"
        }
        HostAbsenceState::Crashed { .. } => {
            if input.launch_phase != DurableLaunchPhase::HostLaunchStarted {
                blockers.push(AbsenceBlocker::HostStorageError {
                    reason: format!(
                        "crashed host conflicts with launch phase {:?}",
                        input.launch_phase
                    ),
                });
            }
            "crashed"
        }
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
    cur_boot: Option<&str>,
    run_finished_at: Option<&str>,
    probe: &dyn ProcessProbe,
    blockers: &mut Vec<AbsenceBlocker>,
) {
    let boot_dead = || {
        proven_dead_by_boot_change(
            &w.host,
            w.boot_id.as_deref(),
            w.machine_id.as_deref(),
            machine,
            cur_boot,
        )
    };
    if let Some(empty) = w.container_empty {
        if !empty && !boot_dead() {
            blockers.push(AbsenceBlocker::ContainerNotProvenEmpty {
                witness_id: w.witness_id,
            });
        }
        return;
    }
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
    if boot_dead() {
        return;
    }
    let Some(pid) = w.pid else {
        if w.exited_at.is_none() {
            blockers.push(AbsenceBlocker::UnsettledWitnessWithoutPid {
                witness_id: w.witness_id,
            });
        }
        return;
    };
    let reused = if let Some(ref rec) = w.recorded_started {
        match verify_process_liveness(pid, rec, probe) {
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
                    reason: "witnessed process is still running".to_string(),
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
            ProcessExistence::Present
                if proven_newer_birth(pid, w.observed_at.as_deref(), run_finished_at, probe) =>
            {
                true
            }
            _ => {
                blockers.push(AbsenceBlocker::WitnessAliveOrUnknown {
                    witness_id: w.witness_id,
                    pid,
                    reason: "witnessed pid is present or unreadable".to_string(),
                });
                false
            }
        }
    };
    if w.process_group && probe.pgid_exists(pid) != ProcessExistence::Absent && !reused {
        blockers.push(AbsenceBlocker::WitnessGroupAliveOrUnknown {
            witness_id: w.witness_id,
            pgid: pid,
        });
    }
}

fn proven_newer_birth(
    pid: u32,
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    probe: &dyn ProcessProbe,
) -> bool {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    proven_newer_birth_at(pid, observed_at, finished_at, now_ms, probe)
}

fn proven_newer_birth_at(
    pid: u32,
    observed_at: Option<&str>,
    finished_at: Option<&str>,
    now_ms: i64,
    probe: &dyn ProcessProbe,
) -> bool {
    let (Some(obs), Some(fin)) = (
        observed_at.and_then(parse_iso_timestamp_ms),
        finished_at.and_then(parse_iso_timestamp_ms),
    ) else {
        return false;
    };
    probe
        .inspect(pid)
        .and_then(|i| i.start_sec)
        .and_then(|s| i64::try_from(s).ok()?.checked_mul(1_000))
        .is_some_and(|born_ms| born_ms <= now_ms && born_ms > obs.max(fin))
}

// ---- RFC 2104 HMAC-SHA256 & Hex Utilities ----------------------------------

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let (mut ipad, mut opad) = ([0x36u8; 64], [0x5cu8; 64]);
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let inner = Sha256::new()
        .chain_update(ipad)
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(opad)
        .chain_update(inner)
        .finalize()
        .into()
}

pub fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

pub fn verify_hmac_sha256_hex(key: &[u8], message: &[u8], signature_hex: &str) -> bool {
    if signature_hex.len() != 64 {
        return false;
    }
    let nib = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    let (chunks, _) = signature_hex.as_bytes().as_chunks::<2>();
    let Some(sig): Option<Vec<u8>> = chunks
        .iter()
        .map(|&[hi, lo]| Some((nib(hi)? << 4) | nib(lo)?))
        .collect()
    else {
        return false;
    };
    constant_time_eq(&sig, &hmac_sha256(key, message))
}

#[cfg(test)]
pub(crate) mod test_support {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Debug, Clone)]
    pub struct FakeProc {
        pub existence: ProcessExistence,
        pub identities: HashMap<IdentityProvider, String>,
        pub info: Option<ProcessInfo>,
        pub command_line: Option<ProcessCommandLine>,
    }

    #[derive(Default)]
    pub struct FakeProbe {
        pub procs: Mutex<HashMap<u32, FakeProc>>,
        pub pgids: Mutex<HashMap<u32, ProcessExistence>>,
        pub boot: Mutex<Option<String>>,
    }

    impl FakeProbe {
        pub fn new(boot_id: Option<&str>) -> Self {
            Self {
                procs: Mutex::new(HashMap::new()),
                pgids: Mutex::new(HashMap::new()),
                boot: Mutex::new(boot_id.map(str::to_string)),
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
                    start_sec: iso_second_to_unix_secs(started).and_then(|s| u64::try_from(s).ok()),
                    start_usec: Some(0),
                    start_ticks: None,
                }),
                command_line: None,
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
                command_line: None,
            });
            entry.existence = existence;
        }

        pub fn set_command_line(&self, pid: u32, cmd: Option<ProcessCommandLine>) {
            let mut map = self.procs.lock().unwrap();
            let entry = map.entry(pid).or_insert_with(|| FakeProc {
                existence: ProcessExistence::Present,
                identities: HashMap::new(),
                info: None,
                command_line: None,
            });
            entry.command_line = cmd;
        }

        pub fn remove(&self, pid: u32) {
            self.procs.lock().unwrap().remove(&pid);
            self.pgids.lock().unwrap().remove(&pid);
        }

        pub fn set_pgid(&self, pgid: u32, existence: ProcessExistence) {
            self.pgids.lock().unwrap().insert(pgid, existence);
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

        fn boot_id(&self) -> Option<String> {
            self.boot.lock().unwrap().clone()
        }

        fn command_line(&self, pid: u32) -> Option<ProcessCommandLine> {
            let map = self.procs.lock().unwrap();
            let entry = map.get(&pid)?;
            if entry.existence != ProcessExistence::Present {
                return None;
            }
            entry.command_line.clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::FakeProbe;
    use super::*;
    use std::path::PathBuf;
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
            host_record: HostAbsenceState::NoPointer,
            launch_phase: DurableLaunchPhase::BeforeHostSpawn,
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

        let info = probe.inspect(self_pid).expect("native inspect self");
        assert_eq!(info.pid, self_pid);
        assert!(info.ppid > 0 && info.pgid > 0);

        let native_id = probe.identity(self_pid, None).expect("native identity");
        assert_eq!(
            verify_process_liveness(self_pid, &native_id, &probe),
            ProcessLiveness::Alive
        );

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

        let old_darwin = format!("darwin:{BOOT_A}:1796718397:100000");
        let new_darwin = format!("darwin:{BOOT_A}:1796718397:100001");
        probe.set_alive(4200, IdentityProvider::DarwinLibproc, &new_darwin);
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

        let post_reboot_darwin = format!("darwin:{BOOT_B}:1796718397:100000");
        probe.set_alive(4201, IdentityProvider::DarwinLibproc, &post_reboot_darwin);
        assert!(verify_process_liveness(4201, &old_darwin, &probe).is_proven_gone());

        let old_proc = format!("proc:{BOOT_A}:123456");
        let new_proc = format!("proc:{BOOT_A}:999999");
        probe.set_alive(4202, IdentityProvider::Proc, &new_proc);
        assert!(verify_process_liveness(4202, &old_proc, &probe).is_proven_gone());
        assert!(!verify_process_liveness(4202, &new_proc, &probe).is_proven_gone());

        let reboot_proc = format!("proc:{BOOT_B}:123456");
        probe.set_alive(4203, IdentityProvider::Proc, &reboot_proc);
        assert!(verify_process_liveness(4203, &old_proc, &probe).is_proven_gone());

        probe.set_alive(4204, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        assert!(verify_process_liveness(4204, "2026-10-29T11:59:59.000Z", &probe).is_proven_gone());
        assert!(verify_process_liveness(4204, "Thu Oct 29 11:59:59 2026", &probe).is_proven_gone());
        assert!(
            !verify_process_liveness(4204, "2026-10-29T13:00:00.000Z", &probe).is_proven_gone()
        );
        assert!(
            !verify_process_liveness(4204, "Thu Oct 29 13:00:00 2026", &probe).is_proven_gone()
        );
    }

    #[test]
    fn provider_mismatch_eperm_and_unknown_formats_fail_closed() {
        let probe = FakeProbe::new(Some(BOOT_A));

        probe.set_existence(5001, ProcessExistence::Present);
        assert!(matches!(
            verify_process_liveness(5001, &format!("proc:{BOOT_A}:42"), &probe),
            ProcessLiveness::Unknown { .. }
        ));

        probe.set_alive(5002, IdentityProvider::Proc, &format!("proc:{BOOT_A}:4242"));
        assert!(matches!(
            verify_process_liveness(5002, "2026-10-29T11:59:59.000Z", &probe),
            ProcessLiveness::Unknown { .. }
        ));

        probe.set_alive(5003, IdentityProvider::PsIso, "2026-10-29T11:59:59.000Z");
        assert!(matches!(
            verify_process_liveness(5003, &format!("proc:{BOOT_A}:4242"), &probe),
            ProcessLiveness::Unknown { .. }
        ));

        probe.set_alive(5004, IdentityProvider::PsIso, "2026-10-29T13:00:00.000Z");
        assert!(matches!(
            verify_process_liveness(5004, "boot:7:4242", &probe),
            ProcessLiveness::Unknown { .. }
        ));

        probe.set_existence(5005, ProcessExistence::Unknown);
        assert!(matches!(
            verify_process_liveness(5005, "2026-10-29T11:59:59.000Z", &probe),
            ProcessLiveness::Unknown { .. }
        ));
        assert!(!verify_process_liveness(0, "2026-10-29T11:59:59.000Z", &probe).is_proven_gone());
        assert!(!verify_process_liveness(1, "2026-10-29T11:59:59.000Z", &probe).is_proven_gone());
    }

    #[test]
    fn linux_proc_stat_parser_handles_adversarial_comm_and_rejects_malformed() {
        let normal = "777 (node) S 1 777 777 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 123456 1000000 200 18446744073709551615\n";
        let parsed = parse_proc_stat(normal).expect("valid stat");
        assert_eq!(
            (
                parsed.comm.as_str(),
                parsed.ppid,
                parsed.pgid,
                parsed.start_ticks
            ),
            ("node", 1, 777, 123456)
        );

        let evil = "777 (evil) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 99999 (x) S 42 888 888 0 -1 4194560 100 0 0 0 1 1 0 0 20 0 1 0 54321 1000000 200 18446744073709551615\n";
        let parsed_evil = parse_proc_stat(evil).expect("evil comm stat");
        assert_eq!(
            (parsed_evil.ppid, parsed_evil.pgid, parsed_evil.start_ticks),
            (42, 888, 54321)
        );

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
    }

    #[test]
    fn proof_of_absence_enforces_durable_launch_phase_and_storage_errors() {
        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

        assert!(prove_run_absent(&base_absent_input(), &machine, &probe).is_proven_absent());

        for blocked_phase in [
            DurableLaunchPhase::Unknown,
            DurableLaunchPhase::HostLaunchStarted,
        ] {
            let mut input = base_absent_input();
            input.launch_phase = blocked_phase;
            assert_eq!(
                prove_run_absent(&input, &machine, &probe),
                AbsenceProof::NotProven {
                    blockers: vec![AbsenceBlocker::MissingHostPointer {
                        phase: blocked_phase,
                    }]
                }
            );
        }

        let mut storage_err = base_absent_input();
        storage_err.host_record = HostAbsenceState::StorageError {
            reason: "spec digest mismatch".to_string(),
        };
        assert_eq!(
            prove_run_absent(&storage_err, &machine, &probe),
            AbsenceProof::NotProven {
                blockers: vec![AbsenceBlocker::HostStorageError {
                    reason: "spec digest mismatch".to_string(),
                }]
            }
        );

        let null_only = RunAbsenceInput {
            run_id: 42,
            mode: RunAbsenceMode::RecoveryBeforeRedispatch,
            run_record_present: true,
            provider_started_at: None,
            witnesses: None,
            owned_subprocess_count: None,
            worktree: WorktreeAbsenceInput::Unchecked,
            host_record: HostAbsenceState::Unchecked,
            launch_phase: DurableLaunchPhase::Unknown,
            grace_elapsed: true,
            run_finished_at: None,
        };
        assert!(!prove_run_absent(&null_only, &machine, &probe).is_proven_absent());

        let mut missing_run = base_absent_input();
        missing_run.run_record_present = false;
        assert!(!prove_run_absent(&missing_run, &machine, &probe).is_proven_absent());

        let mut exited_host = base_absent_input();
        exited_host.host_record = HostAbsenceState::Exited { run_id: 42 };
        assert!(!prove_run_absent(&exited_host, &machine, &probe).is_proven_absent());

        let mut young = base_absent_input();
        young.grace_elapsed = false;
        assert!(!prove_run_absent(&young, &machine, &probe).is_proven_absent());

        let mut bad_wt = base_absent_input();
        bad_wt.worktree = WorktreeAbsenceInput::Checked(WorktreeOccupancy::Unreadable {
            reason: "corrupt JSON".to_string(),
        });
        assert!(!prove_run_absent(&bad_wt, &machine, &probe).is_proven_absent());

        probe.set_alive(
            9001,
            IdentityProvider::DarwinLibproc,
            &format!("darwin:{BOOT_A}:1796718500:0"),
        );
        let mut reused = base_absent_input();
        reused.witnesses = Some(vec![RunProcessWitness {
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
        assert!(prove_run_absent(&reused, &machine, &probe).is_proven_absent());
        reused.mode = RunAbsenceMode::ProcesslessClaim;
        assert!(!prove_run_absent(&reused, &machine, &probe).is_proven_absent());
    }

    #[test]
    fn hmac_sha256_matches_rfc_4231_test_case_2() {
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
                if self.calls.fetch_add(1, Ordering::SeqCst) == 0 || !self.second_absent {
                    ProcessExistence::Present
                } else {
                    ProcessExistence::Absent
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
            fn boot_id(&self) -> Option<String> {
                Some(BOOT_A.to_string())
            }
        }

        let exited = RacingProbe {
            calls: AtomicUsize::new(0),
            second_absent: true,
        };
        assert_eq!(
            verify_process_liveness(8888, &format!("proc:{BOOT_A}:100"), &exited),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess
            }
        );

        let eperm = RacingProbe {
            calls: AtomicUsize::new(0),
            second_absent: false,
        };
        assert!(matches!(
            verify_process_liveness(8888, &format!("proc:{BOOT_A}:100"), &eperm),
            ProcessLiveness::Unknown { .. }
        ));
    }

    #[test]
    fn group_witness_dead_leader_with_live_members_and_legacy_witness_rules() {
        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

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
        probe.set_pgid(7100, ProcessExistence::Absent);
        assert!(prove_run_absent(&group_alive, &machine, &probe).is_proven_absent());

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
        assert!(!prove_run_absent(&foreign, &machine, &probe).is_proven_absent());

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
        assert!(!prove_run_absent(&container, &machine, &probe).is_proven_absent());
        container.witnesses.as_mut().unwrap()[0].container_empty = Some(true);
        assert!(prove_run_absent(&container, &machine, &probe).is_proven_absent());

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
        assert!(!prove_run_absent(&legacy, &machine, &probe).is_proven_absent());
        probe.set_alive(7200, IdentityProvider::PsIso, "2026-12-08T00:05:01.000Z");
        assert!(prove_run_absent(&legacy, &machine, &probe).is_proven_absent());
    }

    #[test]
    fn worktree_occupancy_fails_closed_on_corrupt_and_symlink() {
        let dir = std::env::temp_dir().join(format!("tr-wt-occ-{}", uuid::Uuid::new_v4()));
        let wt = dir.join("wt");
        std::fs::create_dir_all(&wt).expect("mkdir wt");
        let wt = std::fs::canonicalize(&wt).unwrap();
        let probe = FakeProbe::new(Some(BOOT_A));
        let machine = local_machine();

        assert_eq!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unheld
        );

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

        std::fs::write(
            wt.join(WORKTREE_LEASE_MARKER),
            format!("8100 w-1 group {BOOT_B} workstation.local aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n"),
        )
        .unwrap();
        assert_eq!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unheld
        );

        let mut res_os = wt.as_os_str().to_os_string();
        res_os.push(".occupancy");
        let res_path = PathBuf::from(res_os);
        std::fs::write(&res_path, "{broken json").unwrap();
        assert!(matches!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unreadable { .. }
        ));

        std::fs::remove_file(&res_path).unwrap();
        let decoy = dir.join("decoy.json");
        std::fs::write(&decoy, "{}").unwrap();
        std::os::unix::fs::symlink(&decoy, &res_path).unwrap();
        assert!(matches!(
            check_worktree_occupancy(&wt, &machine, &probe),
            WorktreeOccupancy::Unreadable { .. }
        ));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn group_taken_since_exit_covers_all_boundary_cases() {
        let obs_s = "2026-09-12T08:00:00.000Z";
        let obs = Some(obs_s);
        let exited = Some("2026-09-12T08:00:01.000Z");
        let finished = Some("2026-09-12T08:11:00.000Z");
        let t0_ms = parse_iso_timestamp_ms(obs_s).unwrap();
        let after_1h = t0_ms + 3_600_000;
        let sec = |iso: &str| Some((parse_iso_timestamp_ms(iso).unwrap() / 1_000) as u64);

        // All born after run ended.
        assert!(group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[sec("2026-09-12T08:20:00.000Z")]
        ));
        // Born during run, strictly after group exit.
        assert!(group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[sec("2026-09-12T08:05:00.000Z")]
        ));
        // Multiple members, all strictly after exit.
        assert!(group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[
                sec("2026-09-12T08:20:00.000Z"),
                sec("2026-09-12T08:30:00.000Z")
            ]
        ));
        // One member older than exit -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[
                sec("2026-09-12T08:20:00.000Z"),
                sec("2026-09-12T08:00:00.000Z")
            ]
        ));
        // Born in same second as exit -> false (strict >).
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[sec("2026-09-12T08:00:01.000Z")]
        ));
        // Run finished less than 10 minutes ago -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            t0_ms + 11 * 60_000 + 1_000,
            &[sec("2026-09-12T08:12:00.000Z")]
        ));
        // Unreadable member start (None) -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[None]
        ));
        // Empty member slice -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[]
        ));
        // Missing exited_at -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            None,
            after_1h,
            &[sec("2026-09-12T08:20:00.000Z")]
        ));
        // Future clock birth -> false.
        assert!(!group_taken_since_exit_from_births(
            obs,
            finished,
            exited,
            after_1h,
            &[sec("2026-09-12T10:00:00.000Z")]
        ));
    }

    #[test]
    fn native_compat_identity_rss_and_machine_context_helpers() {
        let me = std::process::id();
        let compat = compat_process_identity(me, None).expect("own compat identity");
        #[cfg(target_os = "macos")]
        {
            assert_eq!(
                parse_identity_provider(&compat),
                Some(IdentityProvider::DarwinLibproc)
            );
            let ps = compat_process_identity(me, Some(IdentityProvider::PsIso))
                .expect("explicit ps compat identity");
            assert_eq!(parse_identity_provider(&ps), Some(IdentityProvider::PsIso));
        }
        #[cfg(target_os = "linux")]
        assert_eq!(
            parse_identity_provider(&compat),
            Some(IdentityProvider::Proc)
        );

        let info = NativeProcessProbe.inspect(me).expect("own info");
        assert!(native_os::group_pids(info.pgid)
            .expect("group pids")
            .contains(&me));
        assert!(native_process_group_rss_bytes(info.pgid).is_some_and(|b| b > 0));

        assert_eq!(parse_vm_rss_kb("Name:\tsh\nVmRSS:\t   150 kB\n"), Some(150));
        assert_eq!(
            parse_darwin_platform_uuid(
                r#"  "IOPlatformUUID" = "4CDEA6BB-1AC8-4E7C-BFCF-646F89B8A8A7""#
            ),
            Some("4cdea6bb-1ac8-4e7c-bfcf-646f89b8a8a7".to_string())
        );
        // Hash matches src/machine-identity.ts hashMachineId exact format.
        let h = hash_machine_id(
            "darwin-platform-uuid",
            "4CDEA6BB-1AC8-4E7C-BFCF-646F89B8A8A7",
        );
        assert_eq!(h.len(), 32);
        assert_eq!(
            h,
            hash_machine_id(
                "darwin-platform-uuid",
                "4cdea6bb-1ac8-4e7c-bfcf-646f89b8a8a7"
            )
        );

        let ctx = machine_context_from_os(vec!["alias.local".to_string()]);
        assert!(!ctx.hosts.is_empty());
        assert_eq!(ctx.current_pid, me);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_default_identity_includes_microseconds_and_boot_id() {
        let me = std::process::id();
        let id = compat_process_identity(me, None).expect("default macos identity");
        assert_eq!(
            parse_identity_provider(&id),
            Some(IdentityProvider::DarwinLibproc),
            "default macOS identity must use darwin:<boot>:<sec>:<usec>, got {id}"
        );
        assert!(id.starts_with("darwin:"));
        // Same second but different microsecond must be detected as reused (ProvenGone).
        let mut parts = id.split(':');
        let prefix = parts.next().unwrap();
        let boot = parts.next().unwrap();
        let sec = parts.next().unwrap();
        let usec: u64 = parts.next().unwrap().parse().unwrap();
        let other_usec = if usec == 0 { 1 } else { usec - 1 };
        let same_sec_other_usec = format!("{prefix}:{boot}:{sec}:{other_usec}");
        assert!(matches!(
            verify_process_liveness(me, &same_sec_other_usec, &NativeProcessProbe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::IdentityMismatch { .. }
            }
        ));
        // Different boot UUID must also be detected as reused.
        let other_boot = if boot == BOOT_A { BOOT_B } else { BOOT_A };
        let diff_boot = format!("{prefix}:{other_boot}:{sec}:{usec}");
        assert!(matches!(
            verify_process_liveness(me, &diff_boot, &NativeProcessProbe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::IdentityMismatch { .. }
            }
        ));
    }

    #[test]
    fn unreaped_zombie_child_is_proven_gone() {
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn quick child");
        let pid = child.id();
        // Wait until the child becomes a zombie without reaping it via waitpid.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !NativeProcessProbe.is_zombie(pid) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(
            NativeProcessProbe.is_zombie(pid),
            "expected exited unreaped child {pid} to be detected as zombie"
        );
        // Even while kill(pid, 0) still reports Present for the zombie, verify_process_liveness proves it gone.
        let my_id = compat_process_identity(std::process::id(), None).expect("own identity");
        assert!(matches!(
            verify_process_liveness(pid, &my_id, &NativeProcessProbe),
            ProcessLiveness::ProvenGone {
                reason: GoneReason::NoSuchProcess
            }
        ));
        let _ = child.wait();
    }

    #[test]
    fn command_line_parsers_and_run_host_matcher() {
        // macOS KERN_PROCARGS2 parser: argc + exec_path + NUL padding + argv + ignored envp.
        let mut raw = Vec::new();
        raw.extend_from_slice(&6i32.to_ne_bytes());
        raw.extend_from_slice(b"/opt/homebrew/bin/node\0\0\0");
        for arg in [
            "/opt/homebrew/bin/node",
            "/tmp/dist/cli.js",
            "internal",
            "run-host",
            "--spec",
            "/tmp/state/run-hosts/run-7-abc/spec.json",
            "IGNORED_ENV=1",
        ] {
            raw.extend_from_slice(arg.as_bytes());
            raw.push(0);
        }
        let parsed = parse_darwin_procargs2(&raw).expect("valid procargs2");
        assert_eq!(parsed.exec_path.as_deref(), Some("/opt/homebrew/bin/node"));
        assert_eq!(parsed.argv.len(), 6);
        assert_eq!(parsed.argv[5], "/tmp/state/run-hosts/run-7-abc/spec.json");

        // Linux /proc/<pid>/cmdline parser.
        let linux_argv = parse_linux_proc_cmdline(
            b"/usr/bin/node\0/tmp/dist/cli.js\0internal\0run-host\0--spec\0/tmp/state/run-hosts/run-7-abc/spec.json\0--gate\0",
        );
        assert_eq!(linux_argv.len(), 7);
        assert_eq!(linux_argv[6], "--gate");

        let expected = RunHostCommandExpectation {
            host_dir: "/tmp/state/run-hosts/run-7-abc",
            spec_path: "/tmp/state/run-hosts/run-7-abc/spec.json",
            runtime_dist: "/tmp/dist",
        };
        assert!(matches_run_host_command(&parsed, &expected));

        // Dev/tsx launch form also matches.
        let tsx_cmd = ProcessCommandLine {
            exec_path: Some("/opt/homebrew/bin/node".to_string()),
            argv: vec![
                "/opt/homebrew/bin/node".to_string(),
                "--import".to_string(),
                "file:///repo/node_modules/tsx/dist/loader.mjs".to_string(),
                "/repo/src/cli.ts".to_string(),
                "internal".to_string(),
                "run-host".to_string(),
                "--spec".to_string(),
                "/tmp/state/run-hosts/run-7-abc/spec.json".to_string(),
                "--gate".to_string(),
            ],
        };
        assert!(matches_run_host_command(&tsx_cmd, &expected));

        // Wrong runtime_dist fails for compiled cli.js.
        let wrong_dist = ProcessCommandLine {
            exec_path: Some("/opt/homebrew/bin/node".to_string()),
            argv: vec![
                "/opt/homebrew/bin/node".to_string(),
                "/evil/dist/cli.js".to_string(),
                "internal".to_string(),
                "run-host".to_string(),
                "--spec".to_string(),
                "/tmp/state/run-hosts/run-7-abc/spec.json".to_string(),
            ],
        };
        assert!(!matches_run_host_command(&wrong_dist, &expected));

        // Native OS probe reads our own process command line cleanly.
        let own = NativeProcessProbe
            .command_line(std::process::id())
            .expect("own process command_line");
        assert!(!own.argv.is_empty());
    }
}
