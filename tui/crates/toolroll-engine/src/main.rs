use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};
use toolroll_engine::backup::spawn_live_backup_loop;
use toolroll_engine::db::{backup_copy, verify_sqlite_floor, EngineDb};
use toolroll_engine::git_guard::{
    check_config_include, check_lfs_config, has_nested_repo, pinned_walk,
};
use toolroll_engine::guard::{protect_from_dumps, read_bootstrap_from_fds, EXIT_UNPROTECTED};
use toolroll_engine::housekeeping::{
    handle_housekeeping_route, run_housekeeping_cli, HousekeepingCoordinator,
};
use toolroll_engine::ipc::{
    adopt_socketpair_fd, bind_cli_socket, make_engine_state, serve_cli_socket, serve_role_stream,
    spawn_lag_monitor, Role, RoleEvent, RoleRouter, CLI_SOCKET_NAME, ENGINE_IPC_DIR,
};
use toolroll_engine::liveness::{
    check_worktree_occupancy, compat_process_identity, darwin_proven_reused,
    machine_context_from_os, native_boot_source, native_process_group_rss_bytes,
    process_may_be_alive_native, verify_process_liveness, GoneReason, IdentityProvider,
    MachineContext, NativeProcessProbe, ProcessExistence, ProcessInfo, ProcessLiveness,
    ProcessProbe, WorktreeOccupancy,
};
use toolroll_engine::metrics::EngineMetrics;
use toolroll_engine::runhost_watch::{
    inspect_private_run_host_json, list_private_run_hosts_json, read_runner_process_file_in,
    record_stands_for, recorded_holder_proved_gone, runner_process_filename, HolderGoneProof,
    LaunchBinding, RunnerHolder, RUNNER_PROCESS_DIR,
};
use toolroll_engine::scheduler::{DispatchReport, Scheduler};
use toolroll_engine::supervise::{
    handle_supervision_route, DurableLaunchRecord, RunHostSupervisor, SupervisionHandle,
    SupervisorConfig,
};
use toolroll_engine::worktree_pool::{
    dispatch_worktree_op, handle_worktree_route, open_cli_rw_db, SqliteWorktreeStore,
    StatelessSnapshot, StatelessWorktreeStore,
};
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
        "liveness" => run_liveness(&args[1..]),
        "worktree" => run_worktree(&args[1..]),
        "ledger" => run_housekeeping_cli("ledger", &args[1..]),
        "backup" => run_housekeeping_cli("backup", &args[1..]),
        "retention" => run_housekeeping_cli("retention", &args[1..]),
        "checkout" => run_housekeeping_cli("checkout", &args[1..]),
        "landed" => run_housekeeping_cli("landed", &args[1..]),
        "sweep" => run_housekeeping_cli("sweep", &args[1..]),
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

fn parse_cli_flags<'a>(
    cmd: &str,
    args: &'a [String],
    value_flags: &[&str],
    bool_flags: &[&str],
) -> (
    std::collections::HashMap<&'a str, &'a str>,
    std::collections::HashSet<&'a str>,
) {
    let mut values = std::collections::HashMap::new();
    let mut bools = std::collections::HashSet::new();
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if value_flags.contains(&arg) && i + 1 < args.len() {
            values.insert(arg, args[i + 1].as_str());
            i += 2;
        } else if bool_flags.contains(&arg) {
            bools.insert(arg);
            i += 1;
        } else {
            eprintln!("toolroll-engine {cmd}: unknown argument {arg}");
            std::process::exit(2);
        }
    }
    (values, bools)
}

fn require_path(
    values: &std::collections::HashMap<&str, &str>,
    flag: &str,
    usage: &str,
) -> PathBuf {
    match values.get(flag) {
        Some(v) => PathBuf::from(v),
        None => {
            eprintln!("usage: {usage}");
            std::process::exit(2);
        }
    }
}

fn run_backup_copy(args: &[String]) -> ! {
    let usage = "toolroll-engine backup-copy --from <src> --to <dst>";
    let (values, _) = parse_cli_flags("backup-copy", args, &["--from", "--to"], &[]);
    let src = require_path(&values, "--from", usage);
    let dst = require_path(&values, "--to", usage);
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
    let rest = &args[1..];
    match args[0].as_str() {
        "pinned" => {
            let usage = "toolroll-engine git-check pinned --common <dir> --gitdir <dir> [--linked]";
            let (values, bools) = parse_cli_flags(
                "git-check pinned",
                rest,
                &["--common", "--gitdir"],
                &["--linked"],
            );
            let c = require_path(&values, "--common", usage);
            let g = require_path(&values, "--gitdir", usage);
            let res = pinned_walk(&c, &g, bools.contains("--linked"));
            println!(
                "{}",
                serde_json::to_string(&res).unwrap_or_else(|_| "{}".into())
            );
            std::process::exit(0);
        }
        "nested" => {
            let usage = "toolroll-engine git-check nested --path <dir>";
            let (values, _) = parse_cli_flags("git-check nested", rest, &["--path"], &[]);
            let p = require_path(&values, "--path", usage);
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
            let usage = "toolroll-engine git-check config-include --file <path>";
            let (values, _) = parse_cli_flags("git-check config-include", rest, &["--file"], &[]);
            let f = require_path(&values, "--file", usage);
            println!("{}", json!({ "found": check_config_include(&f) }));
            std::process::exit(0);
        }
        "lfs-config" => {
            let usage = "toolroll-engine git-check lfs-config --checkout <dir>";
            let (values, _) = parse_cli_flags("git-check lfs-config", rest, &["--checkout"], &[]);
            let c = require_path(&values, "--checkout", usage);
            println!("{}", json!({ "unsafe": check_lfs_config(&c) }));
            std::process::exit(0);
        }
        other => {
            eprintln!("toolroll-engine git-check: unknown check {other}");
            std::process::exit(2);
        }
    }
}

struct BootOverrideProbe {
    boot_id: Option<String>,
}

impl ProcessProbe for BootOverrideProbe {
    fn exists(&self, pid: u32) -> ProcessExistence {
        NativeProcessProbe.exists(pid)
    }
    fn pgid_exists(&self, pgid: u32) -> ProcessExistence {
        NativeProcessProbe.pgid_exists(pgid)
    }
    fn identity(&self, pid: u32, provider: Option<IdentityProvider>) -> Option<String> {
        NativeProcessProbe.identity(pid, provider)
    }
    fn inspect(&self, pid: u32) -> Option<ProcessInfo> {
        NativeProcessProbe.inspect(pid)
    }
    fn boot_id(&self) -> Option<String> {
        self.boot_id.clone()
    }
}

fn parse_provider_flag(raw: Option<&str>) -> Result<Option<IdentityProvider>, String> {
    match raw {
        None | Some("compat") => Ok(None),
        Some("proc") => Ok(Some(IdentityProvider::Proc)),
        Some("ps") => Ok(Some(IdentityProvider::PsIso)),
        Some("darwin") => Ok(Some(IdentityProvider::DarwinLibproc)),
        Some(other) => Err(format!("unknown identity provider {other}")),
    }
}

fn open_readonly_db(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open db {}: {e}", path.display()))?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    Ok(conn)
}

fn load_machine_aliases_from_conn(conn: &Connection, machine_id: &str) -> Vec<String> {
    let Ok(mut stmt) = conn.prepare("SELECT host FROM machine_host_alias WHERE machine_id = ?1")
    else {
        return Vec::new();
    };
    stmt.query_map([machine_id], |r| r.get::<_, String>(0))
        .map(|rows| rows.flatten().collect())
        .unwrap_or_default()
}

fn load_runner_holder_from_db(
    db_path: &Path,
    runner_name: &str,
    explicit_host: Option<&str>,
) -> Result<(PathBuf, Option<RunnerHolder>, MachineContext), String> {
    let real_db = std::fs::canonicalize(db_path).unwrap_or_else(|_| db_path.to_path_buf());
    let db_parent = real_db
        .parent()
        .ok_or_else(|| "database path has no parent".to_string())?
        .to_path_buf();
    let conn = open_readonly_db(&real_db)?;
    let holder = conn
        .query_row(
            "SELECT name, host, registered_at, credential_hash FROM runner WHERE name = ?1",
            [runner_name],
            |r| {
                Ok(RunnerHolder {
                    name: r.get(0)?,
                    host: r.get(1)?,
                    registered_at: r.get(2)?,
                    credential_hash: r.get(3)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let mut machine = if let Some(h) = explicit_host {
        let base = machine_context_from_os(Vec::new());
        let matches_self = base.hosts.iter().any(|one| one == h);
        if matches_self {
            base
        } else {
            MachineContext {
                machine_id: None,
                hosts: vec![h.to_string()],
                current_pid: std::process::id(),
            }
        }
    } else {
        machine_context_from_os(Vec::new())
    };
    if let Some(ref mid) = machine.machine_id {
        for alias in load_machine_aliases_from_conn(&conn, mid) {
            if !alias.is_empty() && !machine.hosts.contains(&alias) {
                machine.hosts.push(alias);
            }
        }
    }
    Ok((db_parent, holder, machine))
}

fn load_launch_binding_from_db(db_path: &Path, run_id: i64) -> Option<LaunchBinding> {
    let conn = open_readonly_db(db_path).ok()?;
    let raw: String = conn
        .query_row(
            "SELECT value FROM housekeeping_cursor WHERE key = ?1",
            [format!("run_launch:{run_id}")],
            |r| r.get(0),
        )
        .optional()
        .ok()??;
    let rec: DurableLaunchRecord = serde_json::from_str(&raw).ok()?;
    rec.require_binding().ok()
}

fn load_all_launch_bindings_from_db(db_path: &Path) -> HashMap<i64, LaunchBinding> {
    let mut out = HashMap::new();
    let Ok(conn) = open_readonly_db(db_path) else {
        return out;
    };
    let Ok(mut stmt) =
        conn.prepare("SELECT key, value FROM housekeeping_cursor WHERE key GLOB 'run_launch:*'")
    else {
        return out;
    };
    let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
    else {
        return out;
    };
    for (key, val) in rows.flatten() {
        let Some(run_id) = key
            .strip_prefix("run_launch:")
            .and_then(|s| s.parse::<i64>().ok())
        else {
            continue;
        };
        if let Ok(rec) = serde_json::from_str::<DurableLaunchRecord>(&val) {
            if let Ok(b) = rec.require_binding() {
                out.insert(run_id, b);
            }
        }
    }
    out
}

fn run_liveness(args: &[String]) -> ! {
    if args.is_empty() {
        eprintln!(
            "usage: toolroll-engine liveness <identity|inspect-pid|verify|group-rss|boot-id|may-be-alive|darwin-reused|worktree-occupancy|read-runner-record|verify-runner-record|prove-holder-gone|inspect-run-host|list-run-hosts> ..."
        );
        std::process::exit(2);
    }
    let rest = &args[1..];
    match args[0].as_str() {
        "identity" => {
            let (values, _) =
                parse_cli_flags("liveness identity", rest, &["--pid", "--provider"], &[]);
            let pid: u32 = values
                .get("--pid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let provider = match parse_provider_flag(values.get("--provider").copied()) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("toolroll-engine liveness identity: {e}");
                    std::process::exit(2);
                }
            };
            let id = compat_process_identity(pid, provider);
            println!("{}", json!({ "identity": id }));
            std::process::exit(0);
        }
        "inspect-pid" => {
            let (values, _) = parse_cli_flags("liveness inspect-pid", rest, &["--pid"], &[]);
            let pid: u32 = values
                .get("--pid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if let Some(info) = NativeProcessProbe.inspect(pid) {
                println!(
                    "{}",
                    json!({
                        "found": true,
                        "pid": info.pid,
                        "ppid": info.ppid,
                        "pgid": info.pgid,
                        "identity": NativeProcessProbe.identity(pid, None),
                        "compatIdentity": compat_process_identity(pid, None),
                    })
                );
            } else {
                println!("{}", json!({ "found": false }));
            }
            std::process::exit(0);
        }
        "verify" => {
            let (values, _) =
                parse_cli_flags("liveness verify", rest, &["--pid", "--started"], &[]);
            let pid: u32 = values
                .get("--pid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let started = values.get("--started").copied().unwrap_or("");
            let out = match verify_process_liveness(pid, started, &NativeProcessProbe) {
                ProcessLiveness::Alive => json!({ "status": "alive" }),
                ProcessLiveness::ProvenGone {
                    reason: GoneReason::NoSuchProcess,
                } => json!({ "status": "gone", "reason": "no-such-process" }),
                ProcessLiveness::ProvenGone {
                    reason: GoneReason::IdentityMismatch { recorded, observed },
                } => json!({
                    "status": "gone",
                    "reason": "identity-mismatch",
                    "recorded": recorded,
                    "observed": observed,
                }),
                ProcessLiveness::Unknown { reason } => {
                    json!({ "status": "unknown", "detail": reason })
                }
            };
            println!("{out}");
            std::process::exit(0);
        }
        "group-rss" => {
            let (values, _) = parse_cli_flags("liveness group-rss", rest, &["--pgid"], &[]);
            let pgid: u32 = values
                .get("--pgid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            println!(
                "{}",
                json!({ "bytes": native_process_group_rss_bytes(pgid) })
            );
            std::process::exit(0);
        }
        "boot-id" => {
            println!(
                "{}",
                json!({
                    "bootId": NativeProcessProbe.boot_id(),
                    "source": native_boot_source(),
                })
            );
            std::process::exit(0);
        }
        "may-be-alive" => {
            let (values, bools) = parse_cli_flags(
                "liveness may-be-alive",
                rest,
                &["--pid", "--observed", "--finished", "--exited"],
                &["--group"],
            );
            let pid: u32 = values
                .get("--pid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let alive = process_may_be_alive_native(
                pid,
                bools.contains("--group"),
                values.get("--observed").copied(),
                values.get("--finished").copied(),
                values.get("--exited").copied(),
                &NativeProcessProbe,
            );
            println!("{}", json!({ "alive": alive }));
            std::process::exit(0);
        }
        "darwin-reused" => {
            let (values, bools) = parse_cli_flags(
                "liveness darwin-reused",
                rest,
                &["--pid", "--observed", "--finished", "--exited"],
                &["--group"],
            );
            let pid: u32 = values
                .get("--pid")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let reused = darwin_proven_reused(
                pid,
                bools.contains("--group"),
                values.get("--observed").copied(),
                values.get("--finished").copied(),
                values.get("--exited").copied(),
                &NativeProcessProbe,
            );
            println!("{}", json!({ "reused": reused }));
            std::process::exit(0);
        }
        "worktree-occupancy" => {
            let usage = "toolroll-engine liveness worktree-occupancy --worktree <path> [--self-pid <n>] [--boot-id <id>] [--boot-unknown] [--machine-id <id>] [--hosts <csv>]";
            let (values, bools) = parse_cli_flags(
                "liveness worktree-occupancy",
                rest,
                &[
                    "--worktree",
                    "--self-pid",
                    "--boot-id",
                    "--machine-id",
                    "--hosts",
                ],
                &["--boot-unknown"],
            );
            let wt = require_path(&values, "--worktree", usage);
            let extra_hosts: Vec<String> = values
                .get("--hosts")
                .map(|s| {
                    s.split(',')
                        .map(str::trim)
                        .filter(|h| !h.is_empty())
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let mut machine = if values.contains_key("--hosts") {
                MachineContext {
                    machine_id: values
                        .get("--machine-id")
                        .filter(|s| !s.is_empty())
                        .map(|s| (*s).to_string()),
                    hosts: extra_hosts,
                    current_pid: values
                        .get("--self-pid")
                        .and_then(|s| s.parse().ok())
                        .unwrap_or_else(std::process::id),
                }
            } else {
                let mut m = machine_context_from_os(extra_hosts);
                if let Some(pid) = values.get("--self-pid").and_then(|s| s.parse().ok()) {
                    m.current_pid = pid;
                }
                if let Some(mid) = values.get("--machine-id") {
                    m.machine_id = (!mid.is_empty()).then(|| (*mid).to_string());
                }
                m
            };
            if machine.hosts.is_empty() {
                machine = machine_context_from_os(Vec::new());
            }
            let occ = if bools.contains("--boot-unknown") {
                let probe = BootOverrideProbe { boot_id: None };
                check_worktree_occupancy(&wt, &machine, &probe)
            } else if let Some(b) = values.get("--boot-id") {
                let probe = BootOverrideProbe {
                    boot_id: Some((*b).to_string()),
                };
                check_worktree_occupancy(&wt, &machine, &probe)
            } else {
                check_worktree_occupancy(&wt, &machine, &NativeProcessProbe)
            };
            let out = match occ {
                WorktreeOccupancy::Unheld => json!({ "held": false }),
                WorktreeOccupancy::Held { by, reason } => {
                    json!({ "held": true, "by": by, "reason": reason })
                }
                WorktreeOccupancy::Unreadable { reason } => {
                    json!({ "held": true, "unreadable": reason })
                }
            };
            println!("{out}");
            std::process::exit(0);
        }
        "read-runner-record" => {
            #[derive(serde::Serialize)]
            struct ReadOut {
                record: Option<toolroll_engine::runhost_watch::RunnerProcessRecord>,
            }
            let usage = "toolroll-engine liveness read-runner-record --file <path>";
            let (values, _) =
                parse_cli_flags("liveness read-runner-record", rest, &["--file"], &[]);
            let file = require_path(&values, "--file", usage);
            let record = (|| -> Option<toolroll_engine::runhost_watch::RunnerProcessRecord> {
                let fname = file.file_name()?.to_str()?;
                let dir = file.parent()?;
                if dir.file_name()?.to_str()? != RUNNER_PROCESS_DIR {
                    return None;
                }
                let db_parent = dir.parent()?;
                // Ensure the caller's path did not traverse a symlinked runner-processes folder
                // or a non-canonical parent path mismatching PrivateDir::open_root.
                read_runner_process_file_in(db_parent, fname).ok()
            })();
            // Serialize directly via typed struct so RunnerProcessRecord preserves canonical field order.
            println!(
                "{}",
                serde_json::to_string(&ReadOut { record })
                    .unwrap_or_else(|_| "{\"record\":null}".into())
            );
            std::process::exit(0);
        }
        "verify-runner-record" => {
            #[derive(serde::Serialize)]
            struct VerifyOut<'a> {
                stands: bool,
                #[serde(skip_serializing_if = "Option::is_none")]
                record: Option<&'a toolroll_engine::runhost_watch::RunnerProcessRecord>,
                #[serde(skip_serializing_if = "Option::is_none")]
                why: Option<String>,
            }
            let usage = "toolroll-engine liveness verify-runner-record --db <path> --runner <name> [--host <h>]";
            let (values, _) = parse_cli_flags(
                "liveness verify-runner-record",
                rest,
                &["--db", "--runner", "--host"],
                &[],
            );
            let db_path = require_path(&values, "--db", usage);
            let Some(&runner_name) = values.get("--runner") else {
                eprintln!("usage: {usage}");
                std::process::exit(2);
            };
            let line = match load_runner_holder_from_db(
                &db_path,
                runner_name,
                values.get("--host").copied(),
            ) {
                Ok((db_parent, Some(holder), machine)) => {
                    let fname = runner_process_filename(&holder.name);
                    let rec = read_runner_process_file_in(&db_parent, &fname).ok();
                    match record_stands_for(rec.as_ref(), &holder, &machine) {
                        Ok(valid) => serde_json::to_string(&VerifyOut {
                            stands: true,
                            record: Some(valid),
                            why: None,
                        }),
                        Err(why) => serde_json::to_string(&VerifyOut {
                            stands: false,
                            record: None,
                            why: Some(why),
                        }),
                    }
                }
                Ok((_, None, _)) => serde_json::to_string(&VerifyOut {
                    stands: false,
                    record: None,
                    why: Some("runner not registered".to_string()),
                }),
                Err(why) => serde_json::to_string(&VerifyOut {
                    stands: false,
                    record: None,
                    why: Some(why),
                }),
            };
            println!(
                "{}",
                line.unwrap_or_else(|_| "{\"stands\":false,\"why\":\"serialize error\"}".into())
            );
            std::process::exit(0);
        }
        "prove-holder-gone" => {
            let usage = "toolroll-engine liveness prove-holder-gone --db <path> --runner <name> [--host <h>]";
            let (values, _) = parse_cli_flags(
                "liveness prove-holder-gone",
                rest,
                &["--db", "--runner", "--host"],
                &[],
            );
            let db_path = require_path(&values, "--db", usage);
            let Some(&runner_name) = values.get("--runner") else {
                eprintln!("usage: {usage}");
                std::process::exit(2);
            };
            let out = match load_runner_holder_from_db(
                &db_path,
                runner_name,
                values.get("--host").copied(),
            ) {
                Ok((db_parent, Some(holder), machine)) => match recorded_holder_proved_gone(
                    &db_parent,
                    &holder,
                    &machine,
                    &NativeProcessProbe,
                ) {
                    HolderGoneProof::Gone { detail } => json!({ "gone": true, "detail": detail }),
                    HolderGoneProof::NotGone { why } => json!({ "gone": false, "why": why }),
                },
                Ok((_, None, _)) => json!({ "gone": false, "why": "runner not registered" }),
                Err(why) => json!({ "gone": false, "why": why }),
            };
            println!("{out}");
            std::process::exit(0);
        }
        "inspect-run-host" => {
            let usage = "toolroll-engine liveness inspect-run-host --state-dir <dir> --run-id <n> [--db <path>]";
            let (values, _) = parse_cli_flags(
                "liveness inspect-run-host",
                rest,
                &["--state-dir", "--run-id", "--db"],
                &[],
            );
            let state_dir = require_path(&values, "--state-dir", usage);
            let run_id: i64 = values
                .get("--run-id")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if run_id <= 0 {
                println!("{}", json!({ "status": "no-host" }));
                std::process::exit(0);
            }
            let binding = values
                .get("--db")
                .and_then(|p| load_launch_binding_from_db(Path::new(p), run_id));
            let res = inspect_private_run_host_json(
                &state_dir,
                run_id,
                binding.as_ref(),
                &NativeProcessProbe,
            );
            println!("{res}");
            std::process::exit(0);
        }
        "list-run-hosts" => {
            let usage = "toolroll-engine liveness list-run-hosts --state-dir <dir> [--db <path>]";
            let (values, _) = parse_cli_flags(
                "liveness list-run-hosts",
                rest,
                &["--state-dir", "--db"],
                &[],
            );
            let state_dir = require_path(&values, "--state-dir", usage);
            let bindings = values
                .get("--db")
                .map(|p| load_all_launch_bindings_from_db(Path::new(p)))
                .unwrap_or_default();
            let res = list_private_run_hosts_json(&state_dir, &bindings, &NativeProcessProbe);
            println!("{res}");
            std::process::exit(0);
        }
        other => {
            eprintln!("toolroll-engine liveness: unknown subcommand {other}");
            std::process::exit(2);
        }
    }
}

fn run_worktree(args: &[String]) -> ! {
    if args.is_empty() {
        eprintln!(
            "usage: toolroll-engine worktree <op> (--db <path> | --stateless) (--json <json> | --json-file <path>) [--home <dir>] [--self-pid <pid>] [--machine-id <id>] [--hosts <csv>]"
        );
        std::process::exit(2);
    }
    let op = args[0].as_str();
    let (values, bools) = parse_cli_flags(
        "worktree",
        &args[1..],
        &[
            "--db",
            "--json",
            "--json-file",
            "--home",
            "--self-pid",
            "--machine-id",
            "--hosts",
        ],
        &["--stateless"],
    );
    let raw_json = if let Some(file) = values.get("--json-file") {
        match std::fs::read_to_string(file) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("toolroll-engine worktree {op}: read --json-file: {e}");
                std::process::exit(2);
            }
        }
    } else if let Some(raw) = values.get("--json") {
        (*raw).to_string()
    } else {
        eprintln!("toolroll-engine worktree {op}: missing --json or --json-file");
        std::process::exit(2);
    };
    let body: Value = match serde_json::from_str(&raw_json) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("toolroll-engine worktree {op}: invalid JSON: {e}");
            std::process::exit(2);
        }
    };
    let home = values
        .get("--home")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    let mut machine = machine_context_from_os(Vec::new());
    if let Some(pid_s) = values.get("--self-pid") {
        if let Ok(p) = pid_s.parse::<u32>() {
            machine.current_pid = p;
        }
    }
    if let Some(mid) = values.get("--machine-id") {
        machine.machine_id = Some((*mid).to_string());
    }
    if let Some(hosts) = values.get("--hosts") {
        for h in hosts.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            if !machine.hosts.iter().any(|x| x == h) {
                machine.hosts.push(h.to_string());
            }
        }
    }

    if bools.contains("--stateless") {
        let snap: StatelessSnapshot = body
            .get("snapshot")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
        let store = StatelessWorktreeStore::from_snapshot(snap);
        match dispatch_worktree_op(op, &body, &home, &machine, &store) {
            Ok(result) => {
                let mutations = store.take_mutations();
                println!("{}", json!({ "result": result, "mutations": mutations }));
                std::process::exit(0);
            }
            Err((_, msg)) => {
                eprintln!("toolroll-engine worktree {op}: {msg}");
                std::process::exit(1);
            }
        }
    }

    let Some(db_path) = values.get("--db") else {
        eprintln!("toolroll-engine worktree {op}: missing --db or --stateless");
        std::process::exit(2);
    };
    let conn = match open_cli_rw_db(Path::new(db_path)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("toolroll-engine worktree {op}: {e}");
            std::process::exit(1);
        }
    };
    if let Some(ref mid) = machine.machine_id {
        for alias in load_machine_aliases_from_conn(&conn, mid) {
            if !alias.is_empty() && !machine.hosts.contains(&alias) {
                machine.hosts.push(alias);
            }
        }
    }
    let store = SqliteWorktreeStore { conn: &conn };
    match dispatch_worktree_op(op, &body, &home, &machine, &store) {
        Ok(result) => {
            println!(
                "{}",
                serde_json::to_string(&result).unwrap_or_else(|_| "{}".into())
            );
            std::process::exit(0);
        }
        Err((_, msg)) => {
            eprintln!("toolroll-engine worktree {op}: {msg}");
            std::process::exit(1);
        }
    }
}

fn build_role_router(
    db: Arc<EngineDb>,
    scheduler: Arc<Scheduler>,
    supervisor: SupervisionHandle,
    housekeeping: Arc<HousekeepingCoordinator>,
    machine: MachineContext,
    metrics: Arc<EngineMetrics>,
    exec_events_tx: Option<mpsc::Sender<RoleEvent>>,
) -> RoleRouter {
    Arc::new(
        move |role: Role, method: String, path: String, body: Value| {
            let db_c = db.clone();
            let sched = scheduler.clone();
            let sup = supervisor.clone();
            let hk = housekeeping.clone();
            let mach = machine.clone();
            let met = metrics.clone();
            let ev_tx = exec_events_tx.clone();
            Box::pin(async move {
                if path.starts_with("/v1/worktrees/") {
                    return handle_worktree_route(role, &method, &path, body, db_c, sched, mach)
                        .await;
                }
                if path == "/v1/checkout-plan" || path.starts_with("/v1/housekeeping/") {
                    return handle_housekeeping_route(role, &method, &path, body, hk).await;
                }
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

                    // Slice 2 supervision & liveness routes (role-isolated inside handle_supervision_route).
                    _ => handle_supervision_route(role, &method, &path, body, &sup).await,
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
                    let auth_changed = scheduler.auth_modes_changed();
                    let wake_due = last_sync.elapsed().as_millis() as u64 >= scheduler.next_wake_hint_ms();
                    if wal_changed || auth_changed || wake_due {
                        last_wal_sig = sig;
                        last_sync = Instant::now();
                        if let Ok(changed) = scheduler.sync_state().await {
                            if changed {
                                let reason = if auth_changed {
                                    "auth"
                                } else if wal_changed {
                                    "wal"
                                } else {
                                    "timer"
                                };
                                let _ = exec_events_tx.try_send(RoleEvent {
                                    event: "dispatch.ready".to_string(),
                                    payload: json!({"reason": reason}),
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

    let home_dir = config
        .home_dir
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from(&config.state_dir));
    let scheduler = Scheduler::new(db.clone(), PathBuf::from(&config.state_dir), home_dir);

    let mut machine = tokio::task::spawn_blocking(|| machine_context_from_os(Vec::new()))
        .await
        .unwrap_or_else(|_| MachineContext {
            machine_id: None,
            hosts: Vec::new(),
            current_pid: std::process::id(),
        });
    if let Some(mid) = machine.machine_id.clone() {
        if let Ok(aliases) = db
            .read(Duration::from_secs(2), false, move |conn| {
                Ok(load_machine_aliases_from_conn(conn, &mid))
            })
            .await
        {
            for alias in aliases {
                if !alias.is_empty() && !machine.hosts.contains(&alias) {
                    machine.hosts.push(alias);
                }
            }
        }
    }

    // Capture the current engine_event high-water mark before spawning the supervisor so both role
    // streams receive every event emitted by this boot without replaying old history.
    let initial_event_seq: i64 = db
        .read(Duration::from_secs(2), false, |conn| {
            let seq: i64 = conn
                .query_row("SELECT COALESCE(MAX(seq), 0) FROM engine_event", [], |r| {
                    r.get(0)
                })
                .unwrap_or(0);
            Ok(seq)
        })
        .await
        .unwrap_or(0);

    let sup_cfg = SupervisorConfig::new(PathBuf::from(&config.state_dir), machine.clone());
    let (sup_handle, sup_task) = match RunHostSupervisor::spawn(
        sup_cfg,
        db.clone(),
        metrics.clone(),
        Arc::new(NativeProcessProbe),
    ) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("toolroll-engine: start supervisor failed: {err}");
            db.shutdown();
            return 1;
        }
    };

    let (stop_tx, stop_rx) = watch::channel(false);
    let lag_task = spawn_lag_monitor(metrics.clone(), stop_rx.clone());

    let mut tasks = Vec::new();
    let mut cli_sock_to_clean: Option<PathBuf> = None;
    if let Some(every) = metrics_log_interval() {
        tasks.push(spawn_metrics_log(metrics.clone(), every, stop_rx.clone()));
    }

    let (exec_events_tx, exec_events_rx) = if config.executor_fd.is_some() {
        let (tx, rx) = mpsc::channel::<RoleEvent>(256);
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };

    let housekeeping = HousekeepingCoordinator::new(
        db.clone(),
        scheduler.clone(),
        PathBuf::from(&config.db_path),
        PathBuf::from(&config.state_dir),
        scheduler.home_dir().to_path_buf(),
        machine.clone(),
    );

    let router = build_role_router(
        db.clone(),
        scheduler.clone(),
        sup_handle.clone(),
        housekeeping.clone(),
        machine.clone(),
        metrics.clone(),
        exec_events_tx.clone(),
    );

    if config.enable_live_backup
        && std::env::var("TOOLROLL_LIVE_BACKUP")
            .map(|v| !v.trim().eq_ignore_ascii_case("off"))
            .unwrap_or(true)
    {
        tasks.push(spawn_live_backup_loop(
            db.clone(),
            PathBuf::from(&config.db_path),
            PathBuf::from(&config.state_dir),
            stop_rx.clone(),
        ));
    }

    if let Some(ev_tx) = exec_events_tx {
        let mut sup_exec_rx = sup_handle.subscribe_role_events(Role::Executor, initial_event_seq);
        let sup_fwd_tx = ev_tx.clone();
        let mut sup_fwd_stop = stop_rx.clone();
        tasks.push(tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = sup_fwd_stop.changed() => {
                        if *sup_fwd_stop.borrow() { break; }
                    }
                    ev = sup_exec_rx.recv() => match ev {
                        Some(item) => {
                            if sup_fwd_tx.send(item).await.is_err() { break; }
                        }
                        None => break,
                    }
                }
            }
        }));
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
                sup_handle.shutdown();
                let _ = sup_task.await;
                db.shutdown();
                return 1;
            }
        }
    }

    if let (Some(fd), Some(token)) = (config.console_fd, config.console_token) {
        match adopt_socketpair_fd(fd) {
            Ok(stream) => {
                // Console receives allowlisted summary-only supervision events (never run_host.event or raw output).
                let console_events_rx =
                    sup_handle.subscribe_role_events(Role::Console, initial_event_seq);
                tasks.push(tokio::spawn(serve_role_stream(
                    Role::Console,
                    stream,
                    token,
                    state.clone(),
                    Some(router.clone()),
                    Some(console_events_rx),
                    stop_rx.clone(),
                )));
            }
            Err(err) => {
                eprintln!("toolroll-engine: adopt console fd failed: {err}");
                let _ = stop_tx.send(true);
                sup_handle.shutdown();
                let _ = sup_task.await;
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
                sup_handle.shutdown();
                let _ = sup_task.await;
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
    sup_handle.shutdown();
    for t in tasks {
        let _ = t.await;
    }
    let _ = sup_task.await;
    let _ = lag_task.await;
    if let Some(path) = cli_sock_to_clean {
        let _ = std::fs::remove_file(path);
    }
    db.shutdown();
    0
}
