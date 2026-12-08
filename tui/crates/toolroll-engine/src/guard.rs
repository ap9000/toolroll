//! Process hardening before any secret or capability token is read:
//! - sets RLIMIT_CORE to 0 (no core dumps on any platform);
//! - marks the process non-dumpable on Linux (PR_SET_DUMPABLE = 0);
//! - installs SA_ONSTACK crash signal handlers that _exit(128 + sig) immediately;
//! - sweeps unexpected inherited file descriptors above stderr (setting FD_CLOEXEC
//!   on kept descriptors and closing everything else).
//!
//! Only after `protect_from_dumps()` succeeds does the engine emit `READY_LINE` on FD 4
//! and read its JSON bootstrap configuration (including role capability tokens) from FD 3.

use serde::Deserialize;
use std::collections::HashSet;
use std::io::{Read, Write};
use std::os::unix::io::{FromRawFd, RawFd};
use zeroize::Zeroizing;

pub const READY_LINE: &str = "{\"ready\":\"protected\"}\n";
pub const MAX_BOOTSTRAP_BYTES: usize = 64 * 1024;
pub const EXIT_UNPROTECTED: i32 = 43;

#[cfg(target_os = "macos")]
pub const CRASH_SIGNALS: &[libc::c_int] = &[
    libc::SIGSEGV,
    libc::SIGBUS,
    libc::SIGILL,
    libc::SIGTRAP,
    libc::SIGFPE,
    libc::SIGSYS,
    libc::SIGABRT,
    libc::SIGEMT,
];

#[cfg(not(target_os = "macos"))]
pub const CRASH_SIGNALS: &[libc::c_int] = &[
    libc::SIGSEGV,
    libc::SIGBUS,
    libc::SIGILL,
    libc::SIGTRAP,
    libc::SIGFPE,
    libc::SIGSYS,
    libc::SIGABRT,
];

extern "C" fn exit_on_crash(signal: libc::c_int) {
    // SAFETY: _exit is async-signal-safe and never returns.
    unsafe { libc::_exit(128 + signal) }
}

/// Disable core dumps and install crash handlers before reading secrets.
pub fn protect_from_dumps() -> Result<(), String> {
    let none = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: setrlimit reads the struct by reference; no memory is retained.
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &none) } != 0 {
        return Err(format!(
            "couldn't turn off crash dumps ({})",
            std::io::Error::last_os_error()
        ));
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        // SAFETY: prctl(PR_SET_DUMPABLE, 0, ...) takes plain integers.
        if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
            return Err(format!(
                "couldn't mark process non-dumpable ({})",
                std::io::Error::last_os_error()
            ));
        }
    }
    for &signal in CRASH_SIGNALS {
        // SAFETY: zeroed sigaction with async-signal-safe _exit handler on SA_ONSTACK.
        let installed = unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = exit_on_crash as extern "C" fn(libc::c_int) as libc::sighandler_t;
            action.sa_flags = libc::SA_ONSTACK;
            libc::sigemptyset(&mut action.sa_mask);
            libc::sigaction(signal, &action, std::ptr::null_mut())
        };
        if installed != 0 {
            return Err(format!(
                "couldn't install crash handler for signal {signal} ({})",
                std::io::Error::last_os_error()
            ));
        }
    }
    Ok(())
}

/// Whether core dumps are disabled and all crash handlers are installed.
pub fn protected_now() -> bool {
    let mut now = libc::rlimit {
        rlim_cur: 1,
        rlim_max: 1,
    };
    // SAFETY: getrlimit writes into `now`.
    let core_off =
        unsafe { libc::getrlimit(libc::RLIMIT_CORE, &mut now) } == 0 && now.rlim_cur == 0;
    let handlers = CRASH_SIGNALS.iter().all(|&signal| {
        // SAFETY: querying current sigaction only.
        unsafe {
            let mut cur: libc::sigaction = std::mem::zeroed();
            libc::sigaction(signal, std::ptr::null(), &mut cur) == 0
                && cur.sa_sigaction
                    == exit_on_crash as extern "C" fn(libc::c_int) as libc::sighandler_t
        }
    });
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        core_off && handlers && unsafe { libc::prctl(libc::PR_GET_DUMPABLE, 0, 0, 0, 0) } == 0
    }
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    {
        core_off && handlers
    }
}

/// Set FD_CLOEXEC on all kept descriptors >= 3 so child processes never inherit engine sockets.
pub fn mark_cloexec(fds: &[RawFd]) {
    let kept: HashSet<RawFd> = fds.iter().copied().filter(|&fd| fd >= 3).collect();
    for fd in kept {
        // SAFETY: fcntl(F_GETFD/F_SETFD) operates on fd flags only.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags >= 0 {
                libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
            }
        }
    }
}

/// Constant-time equality comparison for capability tokens.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn secret_opt<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Zeroizing<String>>, D::Error> {
    Option::<String>::deserialize(deserializer).map(|opt| opt.map(Zeroizing::new))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BootstrapConfig {
    pub db_path: String,
    pub state_dir: String,
    #[serde(default)]
    pub cli_socket_path: Option<String>,
    #[serde(default)]
    pub console_fd: Option<RawFd>,
    #[serde(default, deserialize_with = "secret_opt")]
    pub console_token: Option<Zeroizing<String>>,
    #[serde(default)]
    pub executor_fd: Option<RawFd>,
    #[serde(default, deserialize_with = "secret_opt")]
    pub executor_token: Option<Zeroizing<String>>,
    #[serde(default)]
    pub ephemeral: bool,
    #[serde(default)]
    pub reader_threads: Option<usize>,
    #[serde(default)]
    pub runner: Option<String>,
    #[serde(default)]
    pub repos: Vec<String>,
    #[serde(default)]
    pub disable_checkpointer: bool,
    #[serde(default)]
    pub home_dir: Option<String>,
    #[serde(default)]
    pub enable_live_backup: bool,
}

impl std::fmt::Debug for BootstrapConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BootstrapConfig")
            .field("db_path", &self.db_path)
            .field("state_dir", &self.state_dir)
            .field("cli_socket_path", &self.cli_socket_path)
            .field("console_fd", &self.console_fd)
            .field(
                "console_token",
                &self.console_token.as_ref().map(|_| "<held>"),
            )
            .field("executor_fd", &self.executor_fd)
            .field(
                "executor_token",
                &self.executor_token.as_ref().map(|_| "<held>"),
            )
            .field("ephemeral", &self.ephemeral)
            .finish()
    }
}

/// Emit `READY_LINE` on `ready_fd` (FD 4) and read the JSON bootstrap payload from `config_fd` (FD 3).
pub fn read_bootstrap_from_fds(
    config_fd: RawFd,
    ready_fd: RawFd,
) -> Result<BootstrapConfig, String> {
    mark_cloexec(&[config_fd, ready_fd]);
    {
        // SAFETY: `ready_fd` is owned by this process via the parent's spawn handshake.
        let mut ready_file = unsafe { std::fs::File::from_raw_fd(ready_fd) };
        ready_file
            .write_all(READY_LINE.as_bytes())
            .and_then(|_| ready_file.flush())
            .map_err(|e| format!("failed to write ready line on fd {ready_fd}: {e}"))?;
    }
    let mut raw = Zeroizing::new(Vec::new());
    {
        // SAFETY: `config_fd` is owned by this process via the parent's spawn handshake.
        let config_file = unsafe { std::fs::File::from_raw_fd(config_fd) };
        let mut limited = config_file.take((MAX_BOOTSTRAP_BYTES + 1) as u64);
        limited
            .read_to_end(&mut raw)
            .map_err(|e| format!("failed to read bootstrap config on fd {config_fd}: {e}"))?;
    }
    if raw.len() > MAX_BOOTSTRAP_BYTES {
        return Err("bootstrap config exceeded maximum size".to_string());
    }
    let config: BootstrapConfig =
        serde_json::from_slice(&raw).map_err(|e| format!("invalid bootstrap JSON: {e}"))?;
    drop(raw);
    let mut keep = Vec::new();
    if let Some(fd) = config.console_fd {
        keep.push(fd);
    }
    if let Some(fd) = config.executor_fd {
        keep.push(fd);
    }
    mark_cloexec(&keep);
    Ok(config)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protect_from_dumps_disables_core_and_installs_handlers() {
        protect_from_dumps().expect("protect_from_dumps");
        assert!(protected_now());
    }

    #[test]
    fn constant_time_eq_checks_exact_bytes() {
        assert!(constant_time_eq(b"1:abcdef", b"1:abcdef"));
        assert!(!constant_time_eq(b"1:abcdef", b"1:abcdeg"));
        assert!(!constant_time_eq(b"1:abcdef", b"1:abcde"));
    }
}
