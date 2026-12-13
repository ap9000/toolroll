//! One shot. The console passes the paused, accepted stream as fd 3. No reads,
//! path-based identity, peer-supplied selectors, or unsigned success on Linux.
use serde_json::{json, Value};

type Check<T> = Result<T, &'static str>;

fn requirement(team: &str, bundle: &str) -> Check<String> {
    if team.len() != 10
        || !team
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        || bundle.len() > 255
        || !bundle.contains('.')
        || !bundle.split('.').all(|part| {
            !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    {
        return Err("bad_requirement");
    }
    // Apple Developer ID intermediate and Developer ID Application leaf.
    Ok(format!(
        r#"identifier "{bundle}" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "{team}""#
    ))
}

#[cfg(any(target_os = "macos", test))]
fn same_login(uid: u32, local_uid: u32, session: u32, local_session: u32) -> Check<()> {
    if uid != local_uid {
        return Err("different_uid");
    }
    if [0, u32::MAX].contains(&session) || [0, u32::MAX].contains(&local_session) {
        return Err("unknown_session");
    }
    if session != local_session {
        return Err("different_session");
    }
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn signed_identity(status: i32, actual: (&str, &str), expected: (&str, &str)) -> Check<()> {
    match status {
        1 => Err("peer_unsigned"),
        2 | 3 if actual.0 != expected.0 => Err("wrong_team"),
        2 | 3 if actual.1 != expected.1 => Err("wrong_bundle"),
        2 => Err("requirement_failed"),
        3 => Ok(()),
        _ => Err("unverifiable"),
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn cu_credentials(
        fd: i32,
        pid: *mut i32,
        uid: *mut u32,
        session: *mut u32,
        local_session: *mut u32,
        token: *mut u32,
    ) -> i32;
    fn cu_signing(
        token: *const u32,
        text: *const libc::c_char,
        team: *mut u8,
        identifier: *mut u8,
        hash: *mut u8,
    ) -> i32;
    #[cfg(test)]
    fn cu_requirement_valid(text: *const libc::c_char) -> i32;
}

#[cfg(target_os = "macos")]
fn verify(fd: i32, expected: (&str, &str), text: &str) -> Check<Value> {
    use std::ffi::{CStr, CString};

    fn field(buf: &[u8]) -> Check<&str> {
        CStr::from_bytes_until_nul(buf)
            .ok()
            .and_then(|s| s.to_str().ok())
            .ok_or("unverifiable")
    }

    let (mut pid, mut uid, mut session, mut local) = (0, 0, 0, 0);
    let mut token = [0; 8];
    // SAFETY: the SDK shim writes four 32-bit scalars and eight audit words.
    let read = unsafe {
        cu_credentials(
            fd,
            &mut pid,
            &mut uid,
            &mut session,
            &mut local,
            token.as_mut_ptr(),
        )
    };
    if read != 1 || pid <= 0 {
        return Err("no_credentials");
    }
    // SAFETY: geteuid takes no arguments and cannot fail.
    same_login(uid, unsafe { libc::geteuid() }, session, local)?;
    let text = CString::new(text).map_err(|_| "bad_requirement")?;
    let (mut team, mut bundle, mut hash) = ([0; 64], [0; 256], [0; 20]);
    // SAFETY: inputs remain live and buffers match the capacities in peer_darwin.c.
    let status = unsafe {
        cu_signing(
            token.as_ptr(),
            text.as_ptr(),
            team.as_mut_ptr(),
            bundle.as_mut_ptr(),
            hash.as_mut_ptr(),
        )
    };
    let actual = (field(&team)?, field(&bundle)?);
    signed_identity(status, actual, expected)?;
    use std::fmt::Write;
    let mut code_hash = String::with_capacity(40);
    for byte in hash {
        write!(code_hash, "{byte:02x}").map_err(|_| "unverifiable")?;
    }
    Ok(json!({
        "ok": true, "uid": uid, "pid": pid, "sessionId": session.to_string(),
        "consoleSessionId": local.to_string(), "teamId": actual.0,
        "bundleId": actual.1, "codeDirectoryHash": code_hash
    }))
}

#[cfg(target_os = "linux")]
fn verify(fd: i32, _: (&str, &str), _: &str) -> Check<Value> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let size = std::mem::size_of_val(&cred) as libc::socklen_t;
    let mut len = size;
    // SAFETY: getsockopt has an initialized, correctly sized ucred and length.
    let result = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if result != 0 || len != size || cred.pid <= 0 {
        return Err("no_credentials");
    }
    // SAFETY: geteuid takes no arguments and cannot fail.
    if cred.uid != unsafe { libc::geteuid() } {
        return Err("different_uid");
    }
    Err("unsupported_platform")
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn verify(_: i32, _: (&str, &str), _: &str) -> Check<Value> {
    Err("unsupported_platform")
}

pub fn run(fd: i32, args: &[String]) -> Value {
    let result = match args {
        [team, bundle] => {
            requirement(team, bundle).and_then(|text| verify(fd, (team, bundle), &text))
        }
        _ => Err("bad_requirement"),
    };
    result.unwrap_or_else(|reason| json!({"ok": false, "reason": reason}))
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: (&str, &str) = ("R2LSGQ532L", "com.toolroll.mac");

    #[test]
    fn only_literal_selectors_and_developer_id() {
        for (team, bundle) in [
            ("bad", APP.1),
            (APP.0, "com..mac"),
            (APP.0, "mac\" or true"),
            ("000000000\"", APP.1),
        ] {
            assert_eq!(requirement(team, bundle), Err("bad_requirement"));
        }
        let text = requirement(APP.0, APP.1).unwrap();
        for part in [
            APP.0,
            APP.1,
            "anchor apple generic",
            "100.6.2.6",
            "100.6.1.13",
        ] {
            assert!(text.contains(part));
        }
        #[cfg(target_os = "macos")]
        {
            let text = std::ffi::CString::new(text).unwrap();
            // SAFETY: text lives for the synchronous Security.framework parse.
            assert_eq!(unsafe { cu_requirement_valid(text.as_ptr()) }, 1);
        }
    }

    #[test]
    fn rejects_ad_hoc_wrong_identity_and_failed_validity() {
        assert_eq!(signed_identity(1, APP, APP), Err("peer_unsigned"));
        assert_eq!(signed_identity(2, ("other", APP.1), APP), Err("wrong_team"));
        assert_eq!(
            signed_identity(2, (APP.0, "other"), APP),
            Err("wrong_bundle")
        );
        assert_eq!(signed_identity(2, APP, APP), Err("requirement_failed"));
        assert_eq!(signed_identity(0, APP, APP), Err("unverifiable"));
        assert_eq!(signed_identity(3, APP, APP), Ok(()));
    }

    #[test]
    fn binds_both_uid_and_audit_session() {
        assert_eq!(same_login(1, 2, 3, 3), Err("different_uid"));
        assert_eq!(same_login(1, 1, 2, 3), Err("different_session"));
        assert_eq!(same_login(1, 1, 0, 0), Err("unknown_session"));
        assert_eq!(same_login(1, 1, 3, 3), Ok(()));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_real_credentials_but_never_authenticates_linux() {
        use std::os::fd::AsRawFd;
        let (peer, _other) = std::os::unix::net::UnixStream::pair().unwrap();
        assert_eq!(verify(-1, APP, ""), Err("no_credentials"));
        assert_eq!(
            verify(peer.as_raw_fd(), APP, ""),
            Err("unsupported_platform")
        );
    }
}
