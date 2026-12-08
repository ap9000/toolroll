use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use toolroll_engine::db::{backup_copy, verify_sqlite_floor, EngineDb};
use toolroll_engine::git_guard::{
    check_config_include, check_lfs_config, has_nested_repo, pinned_walk,
};
use toolroll_engine::guard::{protect_from_dumps, read_bootstrap_from_fds, EXIT_UNPROTECTED};
use toolroll_engine::ipc::{
    adopt_socketpair_fd, bind_cli_socket, make_engine_state, serve_cli_socket, serve_role_stream,
    spawn_lag_monitor, Role, RoleEvent, RoleRouter, CLI_SOCKET_NAME, ENGINE_IPC_DIR,
};
use toolroll_engine::metrics::EngineMetrics;
use toolroll_engine::scheduler::{DispatchReport, Scheduler};
use toolroll_engine::{schema_contract, version_line};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || args[0] == "--version" || args[0] == "-V" {
        match version_line() {
            Ok(line) => {
                println!("{line}");
                std::process::exit(0);
            }
            Err(err) => {
                eprintln!("toolroll-engine: {err}");
                std::process::exit(2);
            }
        }
    }

    match args[0].as_str() {
        "backup-copy" => run_backup_copy(&args[1..]),
        "git-check" => run_git_check(&args[1..]),
        "serve" => {
            if let Err(err) = protect_from_dumps() {
                eprintln!("toolroll-engine: {err}");
                std::process::exit(EXIT_UNPROTECTED);
            }
            if let Err(err) = verify_sqlite_floor() {
                eprintln!("toolroll-engine: {err}");
                std::process::exit(2);
            }
            let config = match read_bootstrap_from_fds(3, 4) {
                Ok(c) => c,
                Err(err) => {
                    eprintln!("toolroll-engine: bootstrap failed: {err}");
                    std::process::exit(2);
                }
            };
            let rt = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .expect("build tokio runtime");
            let code = rt.block_on(run_daemon(config));
            std::process::exit(code);
        }
        other => {
            eprintln!("toolroll-engine: unknown subcommand {other}");
            std::process::exit(2);
        }
    }
}

fn run_backup_copy(args: &[String]) -> ! {
    let mut from: Option<PathBuf> = None;
    let mut to: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--from" if i + 1 < args.len() => {
                from = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--to" if i + 1 < args.len() => {
                to = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => {
                eprintln!("toolroll-engine backup-copy: unknown argument {other}");
                std::process::exit(2);
            }
        }
    }
    let (Some(src), Some(dst)) = (from, to) else {
        eprintln!("usage: toolroll-engine backup-copy --from <src> --to <dst>");
        std::process::exit(2);
    };
    match backup_copy(&src, &dst) {
        Ok(bytes) => {
            println!("{{\"ok\":true,\"bytes\":{bytes}}}");
            std::process::exit(0);
        }
        Err(err) => {
            eprintln!("toolroll-engine backup-copy: {err}");
            std::process::exit(1);
        }
    }
}

fn run_git_check(args: &[String]) -> ! {
    if args.is_empty() {
        eprintln!("usage: toolroll-engine git-check <pinned|nested|config-include|lfs-config> ...");
        std::process::exit(2);
    }
    match args[0].as_str() {
        "pinned" => {
            let mut common: Option<PathBuf> = None;
            let mut gitdir: Option<PathBuf> = None;
            let mut linked = false;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--common" if i + 1 < args.len() => {
                        common = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--gitdir" if i + 1 < args.len() => {
                        gitdir = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    "--linked" => {
                        linked = true;
                        i += 1;
                    }
                    other => {
                        eprintln!("toolroll-engine git-check pinned: unknown argument {other}");
                        std::process::exit(2);
                    }
                }
            }
            let (Some(c), Some(g)) = (common, gitdir) else {
                eprintln!("usage: toolroll-engine git-check pinned --common <dir> --gitdir <dir> [--linked]");
                std::process::exit(2);
            };
            let res = pinned_walk(&c, &g, linked);
            println!(
                "{}",
                serde_json::to_string(&res).unwrap_or_else(|_| "{}".into())
            );
            std::process::exit(0);
        }
        "nested" => {
            let mut path: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--path" if i + 1 < args.len() => {
                        path = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    other => {
                        eprintln!("toolroll-engine git-check nested: unknown argument {other}");
                        std::process::exit(2);
                    }
                }
            }
            let Some(p) = path else {
                eprintln!("usage: toolroll-engine git-check nested --path <dir>");
                std::process::exit(2);
            };
            match has_nested_repo(&p) {
                Ok(nested) => {
                    println!("{}", json!({ "nested": nested }));
                    std::process::exit(0);
                }
                Err(err) => {
                    eprintln!("toolroll-engine git-check nested: {err}");
                    std::process::exit(1);
                }
            }
        }
        "config-include" => {
            let mut file: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--file" if i + 1 < args.len() => {
                        file = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    other => {
                        eprintln!(
                            "toolroll-engine git-check config-include: unknown argument {other}"
                        );
                        std::process::exit(2);
                    }
                }
            }
            let Some(f) = file else {
                eprintln!("usage: toolroll-engine git-check config-include --file <path>");
                std::process::exit(2);
            };
            let found = check_config_include(&f);
            println!("{}", json!({ "found": found }));
            std::process::exit(0);
        }
        "lfs-config" => {
            let mut checkout: Option<PathBuf> = None;
            let mut i = 1;
            while i < args.len() {
                match args[i].as_str() {
                    "--checkout" if i + 1 < args.len() => {
                        checkout = Some(PathBuf::from(&args[i + 1]));
                        i += 2;
                    }
                    other => {
                        eprintln!("toolroll-engine git-check lfs-config: unknown argument {other}");
                        std::process::exit(2);
                    }
                }
            }
            let Some(c) = checkout else {
                eprintln!("usage: toolroll-engine git-check lfs-config --checkout <dir>");
                std::process::exit(2);
            };
            let unsafe_cfg = check_lfs_config(&c);
            println!("{}", json!({ "unsafe": unsafe_cfg }));
            std::process::exit(0);
        }
        other => {
            eprintln!("toolroll-engine git-check: unknown check {other}");
            std::process::exit(2);
        }
    }
}

fn build_role_router(
    scheduler: Arc<Scheduler>,
    metrics: Arc<EngineMetrics>,
    exec_events_tx: Option<mpsc::Sender<RoleEvent>>,
) -> RoleRouter {
    Arc::new(
        move |role: Role, method: String, path: String, body: Value| {
            let sched = scheduler.clone();
            let met = metrics.clone();
            let ev_tx = exec_events_tx.clone();
            Box::pin(async move {
                match (role, method.as_str(), path.as_str()) {
                    // Executor-only dispatch & landing-hold routes
                    (Role::Executor, "POST", "/v1/dispatch/pop") => {
                        let runner = body
                            .get("runner")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if runner.is_empty() {
                            return Some((400, json!({"error": "missing runner"})));
                        }
                        let repos: Vec<String> = body
                            .get("repos")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                    .collect()
                            })
                            .unwrap_or_default();
                        match sched.pop_next_for(&runner, &repos).await {
                            Ok(resp) => Some((
                                200,
                                serde_json::to_value(resp).unwrap_or_else(|_| json!({})),
                            )),
                            Err(err) => Some((500, json!({"error": err}))),
                        }
                    }
                    (Role::Executor, "POST", "/v1/dispatch/report") => {
                        let report: DispatchReport = match serde_json::from_value(body) {
                            Ok(r) => r,
                            Err(err) => {
                                return Some((
                                    400,
                                    json!({"error": format!("invalid report: {err}")}),
                                ));
                            }
                        };
                        sched.report_dispatch(report);
                        Some((200, json!({"ok": true})))
                    }
                    (Role::Executor, "POST", "/v1/dispatch/poke") => {
                        match sched.sync_state().await {
                            Ok(changed) => {
                                if let Some(ref tx) = ev_tx {
                                    let _ = tx.try_send(RoleEvent {
                                        event: "dispatch.ready".to_string(),
                                        payload: json!({"reason": "poke", "changed": changed}),
                                    });
                                }
                                Some((200, json!({"ok": true, "changed": changed})))
                            }
                            Err(err) => Some((500, json!({"error": err}))),
                        }
                    }
                    (Role::Executor, "POST", "/v1/landing-holds/acquire") => {
                        let refs: Vec<i64> = body
                            .get("taskRefs")
                            .and_then(|v| v.as_array())
                            .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect())
                            .unwrap_or_default();
                        sched.acquire_landing_holds(&refs);
                        Some((200, json!({"ok": true, "count": refs.len()})))
                    }
                    (Role::Executor, "POST", "/v1/landing-holds/release") => {
                        let refs: Vec<i64> = body
                            .get("taskRefs")
                            .and_then(|v| v.as_array())
                            .map(|arr| arr.iter().filter_map(|v| v.as_i64()).collect())
                            .unwrap_or_default();
                        sched.release_landing_holds(&refs);
                        Some((200, json!({"ok": true, "count": refs.len()})))
                    }

                    // Executor + Console hardened Git check routes (blocking pool, off runtime!)
                    (Role::Executor | Role::Console, "POST", "/v1/git/pinned") => {
                        let Some(common) = body
                            .get("common")
                            .and_then(|v| v.as_str())
                            .map(PathBuf::from)
                        else {
                            return Some((400, json!({"error": "missing common"})));
                        };
                        let Some(gitdir) = body
                            .get("gitdir")
                            .and_then(|v| v.as_str())
                            .map(PathBuf::from)
                        else {
                            return Some((400, json!({"error": "missing gitdir"})));
                        };
                        let linked = body
                            .get("linked")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let started = Instant::now();
                        match tokio::task::spawn_blocking(move || {
                            pinned_walk(&common, &gitdir, linked)
                        })
                        .await
                        {
                            Ok(res) => {
                                met.record_git_pinned_ms(started.elapsed().as_millis() as u64);
                                Some((200, serde_json::to_value(res).unwrap_or_else(|_| json!({}))))
                            }
                            Err(err) => {
                                Some((500, json!({"error": format!("git pinned join: {err}")})))
                            }
                        }
                    }
                    (Role::Executor | Role::Console, "POST", "/v1/git/nested") => {
                        let Some(path) =
                            body.get("path").and_then(|v| v.as_str()).map(PathBuf::from)
                        else {
                            return Some((400, json!({"error": "missing path"})));
                        };
                        match tokio::task::spawn_blocking(move || has_nested_repo(&path)).await {
                            Ok(Ok(nested)) => Some((200, json!({"nested": nested}))),
                            Ok(Err(err)) => Some((500, json!({"error": err}))),
                            Err(err) => {
                                Some((500, json!({"error": format!("git nested join: {err}")})))
                            }
                        }
                    }
                    (Role::Executor | Role::Console, "POST", "/v1/git/config-include") => {
                        let Some(file) =
                            body.get("file").and_then(|v| v.as_str()).map(PathBuf::from)
                        else {
                            return Some((400, json!({"error": "missing file"})));
                        };
                        match tokio::task::spawn_blocking(move || check_config_include(&file)).await
                        {
                            Ok(found) => Some((200, json!({"found": found}))),
                            Err(err) => Some((
                                500,
                                json!({"error": format!("git config-include join: {err}")}),
                            )),
                        }
                    }
                    (Role::Executor | Role::Console, "POST", "/v1/git/lfs-config") => {
                        let Some(checkout) = body
                            .get("checkout")
                            .and_then(|v| v.as_str())
                            .map(PathBuf::from)
                        else {
                            return Some((400, json!({"error": "missing checkout"})));
                        };
                        match tokio::task::spawn_blocking(move || check_lfs_config(&checkout)).await
                        {
                            Ok(unsafe_cfg) => Some((200, json!({"unsafe": unsafe_cfg}))),
                            Err(err) => {
                                Some((500, json!({"error": format!("git lfs-config join: {err}")})))
                            }
                        }
                    }

                    // Anything else falls through to 403 route-not-permitted.
                    _ => None,
                }
            })
        },
    )
}

fn wal_signature(wal_path: &std::path::Path) -> (u64, Option<std::time::SystemTime>) {
    match std::fs::metadata(wal_path) {
        Ok(m) => (m.len(), m.modified().ok()),
        Err(_) => (0, None),
    }
}

/// `TOOLROLL_ENGINE_METRICS_EVERY_S`: when set (the shadow run sets it), the engine writes one `engine metrics {json}`
/// line to stderr that often, so a run's whole span is measured rather than only the last metrics window.
fn metrics_log_interval() -> Option<Duration> {
    let raw = std::env::var("TOOLROLL_ENGINE_METRICS_EVERY_S").ok()?;
    let secs: u64 = raw.trim().parse().ok()?;
    (1..=3_600)
        .contains(&secs)
        .then(|| Duration::from_secs(secs))
}

fn spawn_metrics_log(
    metrics: Arc<EngineMetrics>,
    every: Duration,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(every);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let _ = tick.tick().await;
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { break; }
                }
                _ = tick.tick() => {
                    let line = serde_json::to_string(&metrics.snapshot()).unwrap_or_else(|_| "{}".into());
                    eprintln!("engine metrics {line}");
                }
            }
        }
    })
}

fn spawn_wake_watcher(
    scheduler: Arc<Scheduler>,
    db_path: PathBuf,
    exec_events_tx: mpsc::Sender<RoleEvent>,
    mut shutdown: watch::Receiver<bool>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut wal_os = db_path.as_os_str().to_os_string();
        wal_os.push("-wal");
        let wal_path = PathBuf::from(wal_os);

        // Kick off initial snapshot-consistent projection rebuild immediately on engine boot.
        if let Ok(changed) = scheduler.sync_state().await {
            if changed {
                let _ = exec_events_tx.try_send(RoleEvent {
                    event: "dispatch.ready".to_string(),
                    payload: json!({"reason": "init"}),
                });
            }
        }

        let mut last_wal_sig = wal_signature(&wal_path);
        let mut last_sync = Instant::now();
        let mut tick = tokio::time::interval(Duration::from_millis(200));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let _ = tick.tick().await;

        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { break; }
                }
                _ = tick.tick() => {
                    let sig = wal_signature(&wal_path);
                    let wal_changed = sig != last_wal_sig;
                    let wake_due = last_sync.elapsed().as_millis() as u64 >= scheduler.next_wake_hint_ms();
                    if wal_changed || wake_due {
                        last_wal_sig = sig;
                        last_sync = Instant::now();
                        if let Ok(changed) = scheduler.sync_state().await {
                            if changed {
                                let _ = exec_events_tx.try_send(RoleEvent {
                                    event: "dispatch.ready".to_string(),
                                    payload: json!({"reason": if wal_changed { "wal" } else { "timer" }}),
                                });
                            }
                        }
                    }
                }
            }
        }
    })
}

async fn run_daemon(config: toolroll_engine::guard::BootstrapConfig) -> i32 {
    let contract = schema_contract();
    let metrics = Arc::new(EngineMetrics::new());
    let readers = config.reader_threads.unwrap_or_else(|| {
        std::thread::available_parallelism()
            .map(|n| (n.get() / 2).clamp(2, 8))
            .unwrap_or(4)
    });
    let db = match EngineDb::open(
        std::path::Path::new(&config.db_path),
        readers,
        metrics.clone(),
        !config.disable_checkpointer,
    ) {
        Ok(db) => db,
        Err(err) => {
            eprintln!("toolroll-engine: open db failed: {err}");
            return 1;
        }
    };
    let state = match make_engine_state(db.clone(), metrics.clone(), contract.schema_version) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("toolroll-engine: init state failed: {err}");
            db.shutdown();
            return 1;
        }
    };

    let scheduler = Scheduler::new(db.clone(), PathBuf::from(&config.state_dir));
    let (stop_tx, stop_rx) = watch::channel(false);
    let lag_task = spawn_lag_monitor(metrics.clone(), stop_rx.clone());

    let mut tasks = Vec::new();
    let mut cli_sock_to_clean: Option<PathBuf> = None;
    if let Some(every) = metrics_log_interval() {
        tasks.push(spawn_metrics_log(metrics.clone(), every, stop_rx.clone()));
    }

    let (exec_events_tx, exec_events_rx) = if config.executor_fd.is_some() {
        let (tx, rx) = mpsc::channel::<RoleEvent>(64);
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };

    let router = build_role_router(scheduler.clone(), metrics.clone(), exec_events_tx.clone());

    if let Some(ev_tx) = exec_events_tx {
        tasks.push(spawn_wake_watcher(
            scheduler.clone(),
            PathBuf::from(&config.db_path),
            ev_tx,
            stop_rx.clone(),
        ));
    }

    if !config.ephemeral {
        let cli_path = config
            .cli_socket_path
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(&config.state_dir)
                    .join(ENGINE_IPC_DIR)
                    .join(CLI_SOCKET_NAME)
            });
        match bind_cli_socket(&cli_path) {
            Ok(listener) => {
                cli_sock_to_clean = Some(cli_path);
                tasks.push(tokio::spawn(serve_cli_socket(
                    listener,
                    state.clone(),
                    stop_rx.clone(),
                )));
            }
            Err(err) => {
                eprintln!("toolroll-engine: bind cli socket failed: {err}");
                let _ = stop_tx.send(true);
                db.shutdown();
                return 1;
            }
        }
    }

    if let (Some(fd), Some(token)) = (config.console_fd, config.console_token) {
        match adopt_socketpair_fd(fd) {
            Ok(stream) => {
                tasks.push(tokio::spawn(serve_role_stream(
                    Role::Console,
                    stream,
                    token,
                    state.clone(),
                    Some(router.clone()),
                    None,
                    stop_rx.clone(),
                )));
            }
            Err(err) => {
                eprintln!("toolroll-engine: adopt console fd failed: {err}");
                let _ = stop_tx.send(true);
                db.shutdown();
                return 1;
            }
        }
    }

    let mut ephemeral_exec_task = None;
    if let (Some(fd), Some(token)) = (config.executor_fd, config.executor_token) {
        match adopt_socketpair_fd(fd) {
            Ok(stream) => {
                let sched_on_close = scheduler.clone();
                let st = state.clone();
                let rtr = router.clone();
                let stop_exec = stop_rx.clone();
                let handle = tokio::spawn(async move {
                    serve_role_stream(
                        Role::Executor,
                        stream,
                        token,
                        st,
                        Some(rtr),
                        exec_events_rx,
                        stop_exec,
                    )
                    .await;
                    sched_on_close.on_executor_disconnected();
                });
                if config.ephemeral {
                    ephemeral_exec_task = Some(handle);
                } else {
                    tasks.push(handle);
                }
            }
            Err(err) => {
                eprintln!("toolroll-engine: adopt executor fd failed: {err}");
                let _ = stop_tx.send(true);
                db.shutdown();
                return 1;
            }
        }
    }

    // Wait for SIGTERM/SIGINT, or in ephemeral mode also exit when the attached executor channel closes.
    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();

    tokio::select! {
        _ = async {
            if let Some(ref mut s) = sigterm { s.recv().await; } else { std::future::pending::<()>().await; }
        } => {}
        _ = async {
            if let Some(ref mut s) = sigint { s.recv().await; } else { std::future::pending::<()>().await; }
        } => {}
        _ = async {
            if let Some(handle) = ephemeral_exec_task {
                let _ = handle.await;
            } else {
                std::future::pending::<()>().await;
            }
        } => {}
    }

    let _ = stop_tx.send(true);
    for t in tasks {
        let _ = t.await;
    }
    let _ = lag_task.await;
    if let Some(path) = cli_sock_to_clean {
        let _ = std::fs::remove_file(path);
    }
    db.shutdown();
    0
}
