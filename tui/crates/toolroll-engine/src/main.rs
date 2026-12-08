use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::watch;
use toolroll_engine::db::{backup_copy, verify_sqlite_floor, EngineDb};
use toolroll_engine::guard::{protect_from_dumps, read_bootstrap_from_fds, EXIT_UNPROTECTED};
use toolroll_engine::ipc::{
    adopt_socketpair_fd, bind_cli_socket, make_engine_state, serve_cli_socket, serve_role_stream,
    spawn_lag_monitor, Role, CLI_SOCKET_NAME, ENGINE_IPC_DIR,
};
use toolroll_engine::metrics::EngineMetrics;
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
        "backup-copy" => {
            let mut from: Option<PathBuf> = None;
            let mut to: Option<PathBuf> = None;
            let mut i = 1;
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

    let (stop_tx, stop_rx) = watch::channel(false);
    let lag_task = spawn_lag_monitor(metrics.clone(), stop_rx.clone());

    let mut tasks = Vec::new();
    let mut cli_sock_to_clean: Option<PathBuf> = None;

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
                    None,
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
                let handle = tokio::spawn(serve_role_stream(
                    Role::Executor,
                    stream,
                    token,
                    state.clone(),
                    None,
                    None,
                    stop_rx.clone(),
                ));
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
    let mut sigint =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();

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
