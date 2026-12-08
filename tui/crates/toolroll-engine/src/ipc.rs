//! Hardened IPC layer:
//! - Inherited anonymous `socketpair(AF_UNIX, SOCK_STREAM)` multiplexed NDJSON channels for
//!   `console` and `executor` roles (zero filesystem path, constant-time capability token auth,
//!   strict per-role route allowlist, full-duplex server-pushed events).
//! - `<stateDir>/engine-ipc/cli.sock` (0700 dir, 0600 sock) with `LOCAL_PEERCRED` (macOS) /
//!   `SO_PEERCRED` (Linux) UID verification serving minimal HTTP/1.1 (`GET /v1/health`, `GET /v1/metrics`).
//! - 50 ms Tokio runtime lag monitor emitting `engine runtime blocked for Xs (<stage>)` when lag > 250 ms.

use crate::db::{verify_sqlite_floor, EngineDb};
use crate::guard::constant_time_eq;
use crate::metrics::EngineMetrics;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::os::unix::fs::FileTypeExt;
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, watch};
use zeroize::Zeroizing;

pub const ENGINE_IPC_DIR: &str = "engine-ipc";
pub const CLI_SOCKET_NAME: &str = "cli.sock";
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
const MAX_HTTP_REQ_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Console,
    Executor,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Console => "console",
            Role::Executor => "executor",
        }
    }
}

#[derive(Deserialize)]
pub struct RoleRequest {
    pub id: u64,
    #[serde(default)]
    pub token: String,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub body: Value,
}

#[derive(Serialize)]
pub struct RoleResponse {
    pub id: u64,
    pub status: u16,
    pub body: Value,
}

#[derive(Serialize)]
pub struct RoleEvent {
    pub event: String,
    pub payload: Value,
}

pub struct EngineState {
    pub db: Arc<EngineDb>,
    pub metrics: Arc<EngineMetrics>,
    pub sqlite_version: String,
    pub schema_version: u32,
    pub started_at: Instant,
}

impl EngineState {
    pub fn health_json(&self) -> Value {
        json!({
            "ok": true,
            "pid": std::process::id(),
            "sqliteVersion": self.sqlite_version,
            "schemaVersion": self.schema_version,
            "uptimeMs": self.started_at.elapsed().as_millis() as u64,
        })
    }

    pub fn metrics_json(&self) -> Value {
        serde_json::to_value(self.metrics.snapshot()).unwrap_or_else(|_| json!({}))
    }
}

/// Optional application-level route hook (used by Slice 1+ scheduler/git/projection routes).
pub type RoleRouter = Arc<
    dyn Fn(
            Role,
            String,
            String,
            Value,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<(u16, Value)>> + Send>>
        + Send
        + Sync,
>;

/// Verify that a connected Unix socket peer belongs to the same effective OS UID.
pub fn verify_peer_uid(stream: &UnixStream) -> Result<libc::uid_t, String> {
    let fd = stream.as_raw_fd();
    let expected = unsafe { libc::geteuid() };
    #[cfg(target_os = "macos")]
    {
        let mut uid: libc::uid_t = libc::uid_t::MAX;
        let mut gid: libc::gid_t = libc::gid_t::MAX;
        // SAFETY: getpeereid writes peer uid/gid into valid stack pointers.
        if unsafe { libc::getpeereid(fd, &mut uid, &mut gid) } != 0 {
            return Err(format!(
                "getpeereid failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if uid != expected {
            return Err(format!("peer uid {uid} does not match expected {expected}"));
        }
        Ok(uid)
    }
    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: getsockopt(SO_PEERCRED) populates `cred`.
        if unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                (&mut cred as *mut libc::ucred).cast(),
                &mut len,
            )
        } != 0
        {
            return Err(format!(
                "SO_PEERCRED failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if cred.uid != expected {
            return Err(format!(
                "peer uid {} does not match expected {expected}",
                cred.uid
            ));
        }
        Ok(cred.uid)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (fd, expected);
        Err("peer credential check unsupported on this platform".to_string())
    }
}

/// Bind `<stateDir>/engine-ipc/cli.sock` with strict 0700 dir + 0600 socket permissions, refusing symlinks.
pub fn bind_cli_socket(sock_path: &Path) -> Result<UnixListener, String> {
    let parent = sock_path
        .parent()
        .ok_or_else(|| "cli socket path has no parent directory".to_string())?;
    if !parent.exists() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("create ipc dir {}: {e}", parent.display()))?;
    }
    let meta = std::fs::symlink_metadata(parent)
        .map_err(|e| format!("stat ipc dir {}: {e}", parent.display()))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "ipc dir {} is a symlink or not a directory",
            parent.display()
        ));
    }
    chmod_strict(parent, 0o700 as libc::mode_t)?;

    if let Ok(existing) = std::fs::symlink_metadata(sock_path) {
        if existing.file_type().is_socket() {
            std::fs::remove_file(sock_path)
                .map_err(|e| format!("remove stale socket {}: {e}", sock_path.display()))?;
        } else {
            return Err(format!(
                "refusing to remove non-socket file at {}",
                sock_path.display()
            ));
        }
    }

    let listener = UnixListener::bind(sock_path)
        .map_err(|e| format!("bind cli socket {}: {e}", sock_path.display()))?;
    chmod_strict(sock_path, 0o600 as libc::mode_t)?;
    Ok(listener)
}

fn chmod_strict(path: &Path, mode: libc::mode_t) -> Result<(), String> {
    use std::os::unix::ffi::OsStrExt;
    let c_path = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| "invalid NUL in path".to_string())?;
    // SAFETY: c_path is a valid NUL-terminated path; mode is platform libc::mode_t.
    if unsafe { libc::chmod(c_path.as_ptr(), mode) } != 0 {
        return Err(format!(
            "chmod {:o} {}: {}",
            mode,
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

/// Serve minimal HTTP/1.1 (`GET /v1/health`, `GET /v1/metrics`) on `<stateDir>/engine-ipc/cli.sock`.
pub async fn serve_cli_socket(
    listener: UnixListener,
    state: Arc<EngineState>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() { break; }
            }
            accepted = listener.accept() => {
                let Ok((stream, _)) = accepted else { continue };
                if verify_peer_uid(&stream).is_err() {
                    continue;
                }
                let st = state.clone();
                tokio::spawn(async move {
                    handle_cli_http(stream, st).await;
                });
            }
        }
    }
}

async fn handle_cli_http(mut stream: UnixStream, state: Arc<EngineState>) {
    let mut buf = vec![0u8; 4096];
    let mut received = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)).await {
            Ok(Ok(0)) => return,
            Ok(Ok(n)) => {
                received.extend_from_slice(&buf[..n]);
                if received.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
                if received.len() > MAX_HTTP_REQ_BYTES {
                    let _ =
                        write_http_json(&mut stream, 413, &json!({"error":"request too large"}))
                            .await;
                    return;
                }
            }
            _ => return,
        }
    }
    let header_text = String::from_utf8_lossy(&received);
    let first_line = header_text.lines().next().unwrap_or("");
    let mut parts = first_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("").split('?').next().unwrap_or("");

    let (status, body) = match (method, path) {
        ("GET", "/v1/health") => (200u16, state.health_json()),
        ("GET", "/v1/metrics") => (200u16, state.metrics_json()),
        _ => (
            404u16,
            json!({"error": "not found on cli socket", "method": method, "path": path}),
        ),
    };
    let _ = write_http_json(&mut stream, status, &body).await;
}

async fn write_http_json(
    stream: &mut UnixStream,
    status: u16,
    body: &Value,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        413 => "Payload Too Large",
        _ => "Internal Server Error",
    };
    let payload = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(&payload).await?;
    stream.flush().await
}

/// Convert an inherited raw socketpair FD into a Tokio UnixStream.
pub fn adopt_socketpair_fd(fd: RawFd) -> Result<UnixStream, String> {
    // SAFETY: fd was inherited exclusively by this process as a connected AF_UNIX SOCK_STREAM.
    let std_stream = unsafe { StdUnixStream::from_raw_fd(fd) };
    std_stream
        .set_nonblocking(true)
        .map_err(|e| format!("set_nonblocking on fd {fd}: {e}"))?;
    UnixStream::from_std(std_stream).map_err(|e| format!("adopt UnixStream fd {fd}: {e}"))
}

/// Serve a role-scoped multiplexed NDJSON session on an inherited anonymous `socketpair` FD.
/// Returns `Ok(())` when the peer closes cleanly or shutdown fires.
pub async fn serve_role_stream(
    role: Role,
    stream: UnixStream,
    expected_token: Zeroizing<String>,
    state: Arc<EngineState>,
    router: Option<RoleRouter>,
    mut extra_events: Option<mpsc::Receiver<RoleEvent>>,
    mut shutdown: watch::Receiver<bool>,
) {
    let (read_half, mut write_half) = tokio::io::split(stream);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);

    // Writer task: serializes responses and pushed events onto the single socketpair FD.
    let mut pressure_rx = state.db.subscribe_checkpoint_pressure();
    let writer_out = out_tx.clone();
    let mut pressure_shutdown = shutdown.clone();
    let pressure_fwd = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = pressure_shutdown.changed() => {
                    if *pressure_shutdown.borrow() { break; }
                }
                ev = pressure_rx.recv() => {
                    if let Ok(p) = ev {
                        let line = serde_json::to_string(&RoleEvent {
                            event: "wal.checkpoint_pressure".to_string(),
                            payload: serde_json::to_value(p).unwrap_or_else(|_| json!({})),
                        });
                        if let Ok(s) = line {
                            let _ = writer_out.try_send(s);
                        }
                    }
                }
            }
        }
    });

    let extra_out = out_tx.clone();
    let mut extra_shutdown = shutdown.clone();
    let extra_fwd = tokio::spawn(async move {
        let Some(ref mut rx) = extra_events else {
            return;
        };
        loop {
            tokio::select! {
                _ = extra_shutdown.changed() => {
                    if *extra_shutdown.borrow() { break; }
                }
                msg = rx.recv() => {
                    match msg {
                        Some(ev) => {
                            if let Ok(s) = serde_json::to_string(&ev) {
                                if extra_out.send(s).await.is_err() { break; }
                            }
                        }
                        None => break,
                    }
                }
            }
        }
    });

    let write_task = tokio::spawn(async move {
        while let Some(mut line) = out_rx.recv().await {
            line.push('\n');
            if write_half.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if write_half.flush().await.is_err() {
                break;
            }
        }
    });

    let mut reader = BufReader::new(read_half);
    let mut line_buf = Vec::new();
    loop {
        line_buf.clear();
        let read_res = tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() { break; }
                continue;
            }
            r = reader.read_until(b'\n', &mut line_buf) => r,
        };
        match read_res {
            Ok(0) => break,
            Ok(_) => {
                if line_buf.len() > MAX_LINE_BYTES {
                    let _ = out_tx
                        .send(
                            serde_json::to_string(&RoleResponse {
                                id: 0,
                                status: 413,
                                body: json!({"error": "frame too large"}),
                            })
                            .unwrap_or_default(),
                        )
                        .await;
                    continue;
                }
                let trimmed = std::str::from_utf8(&line_buf).unwrap_or("").trim();
                if trimmed.is_empty() {
                    continue;
                }
                let req: RoleRequest = match serde_json::from_str(trimmed) {
                    Ok(r) => r,
                    Err(e) => {
                        let _ = out_tx
                            .send(
                                serde_json::to_string(&RoleResponse {
                                    id: 0,
                                    status: 400,
                                    body: json!({"error": format!("invalid json: {e}")}),
                                })
                                .unwrap_or_default(),
                            )
                            .await;
                        continue;
                    }
                };
                if !constant_time_eq(req.token.as_bytes(), expected_token.as_bytes()) {
                    let _ = out_tx
                        .send(
                            serde_json::to_string(&RoleResponse {
                                id: req.id,
                                status: 401,
                                body: json!({"error": "invalid role capability token"}),
                            })
                            .unwrap_or_default(),
                        )
                        .await;
                    continue;
                }
                let out = out_tx.clone();
                let st = state.clone();
                let rtr = router.clone();
                tokio::spawn(async move {
                    let (status, body) =
                        dispatch_role_request(role, req.method, req.path, req.body, st, rtr).await;
                    if let Ok(text) = serde_json::to_string(&RoleResponse {
                        id: req.id,
                        status,
                        body,
                    }) {
                        let _ = out.send(text).await;
                    }
                });
            }
            Err(_) => break,
        }
    }

    pressure_fwd.abort();
    extra_fwd.abort();
    drop(out_tx);
    let _ = write_task.await;
}

async fn dispatch_role_request(
    role: Role,
    method: String,
    path: String,
    body: Value,
    state: Arc<EngineState>,
    router: Option<RoleRouter>,
) -> (u16, Value) {
    match (method.as_str(), path.as_str()) {
        ("GET", "/v1/health") => {
            let mut h = state.health_json();
            if let Some(obj) = h.as_object_mut() {
                obj.insert("role".to_string(), json!(role.as_str()));
            }
            (200, h)
        }
        ("GET", "/v1/metrics") => (200, state.metrics_json()),
        _ => {
            if let Some(r) = router {
                if let Some(ans) = r(role, method.clone(), path.clone(), body).await {
                    return ans;
                }
            }
            (
                403,
                json!({
                    "error": "route not permitted for role",
                    "role": role.as_str(),
                    "method": method,
                    "path": path,
                }),
            )
        }
    }
}

/// 50 ms Tokio runtime lag monitor; logs `engine runtime blocked for Xs (runtime)` whenever lag > 250 ms.
pub fn spawn_lag_monitor(
    metrics: Arc<EngineMetrics>,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let cadence = Duration::from_millis(50);
        let mut tick = tokio::time::interval(cadence);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let _ = tick.tick().await;
        let mut last = Instant::now();
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { break; }
                }
                _ = tick.tick() => {
                    let now = Instant::now();
                    let elapsed = now.saturating_duration_since(last);
                    last = now;
                    let lag_ms = elapsed.saturating_sub(cadence).as_millis() as u64;
                    metrics.record_runtime_lag_ms(lag_ms);
                    if lag_ms > 250 {
                        let secs = (lag_ms as f64) / 1000.0;
                        eprintln!("engine runtime blocked for {secs:.2}s (runtime)");
                    }
                }
            }
        }
    })
}

pub fn make_engine_state(
    db: Arc<EngineDb>,
    metrics: Arc<EngineMetrics>,
    schema_version: u32,
) -> Result<Arc<EngineState>, String> {
    let sqlite_version = verify_sqlite_floor()?;
    Ok(Arc::new(EngineState {
        db,
        metrics,
        sqlite_version,
        schema_version,
        started_at: Instant::now(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn role_socketpair_enforces_token_and_role_isolation() {
        let dir =
            std::env::temp_dir().join(format!("toolroll-engine-ipc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("orders.db");
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics.clone(), false).expect("open db");
        let state = make_engine_state(db.clone(), metrics, 205).expect("state");

        let (server_stream, client_stream) = UnixStream::pair().expect("socketpair");
        let (stop_tx, stop_rx) = watch::channel(false);
        let token = Zeroizing::new("1:deadbeef".to_string());

        let router: RoleRouter = Arc::new(|role, _method, path, _body| {
            Box::pin(async move {
                if role == Role::Executor && path == "/v1/executor/ping" {
                    Some((200, json!({"pong": true})))
                } else {
                    None
                }
            })
        });

        let server = tokio::spawn(serve_role_stream(
            Role::Console,
            server_stream,
            token,
            state,
            Some(router),
            None,
            stop_rx,
        ));

        let (r, mut w) = tokio::io::split(client_stream);
        let mut lines = BufReader::new(r).lines();

        // 1. Bad token -> 401
        w.write_all(
            b"{\"id\":1,\"token\":\"1:wrong\",\"method\":\"GET\",\"path\":\"/v1/health\"}\n",
        )
        .await
        .expect("write");
        let resp1: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(resp1["id"], 1);
        assert_eq!(resp1["status"], 401);

        // 2. Valid token on /v1/health -> 200 with role=console
        w.write_all(
            b"{\"id\":2,\"token\":\"1:deadbeef\",\"method\":\"GET\",\"path\":\"/v1/health\"}\n",
        )
        .await
        .expect("write");
        let resp2: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(resp2["id"], 2);
        assert_eq!(resp2["status"], 200);
        assert_eq!(resp2["body"]["role"], "console");

        // 3. Console cannot call executor-only route -> 403
        w.write_all(b"{\"id\":3,\"token\":\"1:deadbeef\",\"method\":\"POST\",\"path\":\"/v1/executor/ping\"}\n")
            .await
            .expect("write");
        let resp3: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(resp3["id"], 3);
        assert_eq!(resp3["status"], 403);

        let _ = stop_tx.send(true);
        drop(w);
        drop(lines);
        let _ = server.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cli_socket_has_strict_permissions_and_serves_health_only() {
        let short = &uuid::Uuid::new_v4().simple().to_string()[..8];
        let dir = std::path::PathBuf::from(format!("/tmp/tr-eng-{short}"));
        let ipc_dir = dir.join(ENGINE_IPC_DIR);
        let sock_path = ipc_dir.join(CLI_SOCKET_NAME);
        std::fs::create_dir_all(&dir).expect("mkdir");
        let db_path = dir.join("orders.db");
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics.clone(), false).expect("open db");
        let state = make_engine_state(db.clone(), metrics, 205).expect("state");

        let listener = bind_cli_socket(&sock_path).expect("bind");
        let dir_mode =
            (std::fs::metadata(&ipc_dir).unwrap().permissions().mode() & 0o777) as libc::mode_t;
        let sock_mode =
            (std::fs::metadata(&sock_path).unwrap().permissions().mode() & 0o777) as libc::mode_t;
        assert_eq!(dir_mode, 0o700 as libc::mode_t);
        assert_eq!(sock_mode, 0o600 as libc::mode_t);

        let (stop_tx, stop_rx) = watch::channel(false);
        let srv = tokio::spawn(serve_cli_socket(listener, state, stop_rx));

        let mut conn = UnixStream::connect(&sock_path).await.expect("connect");
        conn.write_all(b"GET /v1/health HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await
            .expect("req");
        let mut resp = String::new();
        conn.read_to_string(&mut resp).await.expect("read");
        assert!(resp.starts_with("HTTP/1.1 200 OK"), "got: {resp}");
        assert!(resp.contains("\"ok\":true"), "got: {resp}");

        let _ = stop_tx.send(true);
        let _ = srv.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
