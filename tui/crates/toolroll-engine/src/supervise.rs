//! Engine-side detached run-host supervision loop (`kqueue`/`inotify` + native `libproc`/`/proc`).
//!
//! Replaces TS 80 ms `/bin/ps` + double-`fsyncSync` polling (`src/run-host.ts` `tailRunHost`,
//! `inspectRunHost`, `listRunHostRecords`) with an event-driven actor inside `toolroll-engine`:
//! - Watches `<stateDir>/run-hosts/` (and `<stateDir>/runner-processes/`) via `RunHostWatcher`.
//! - Attaches per-run watches to `<hostDir>/` and `<hostDir>/events.jsonl` plus kernel PID exit
//!   watches (`EVFILT_PROC | NOTE_EXIT` on macOS).
//! - Drains `events.jsonl` idempotently by `seq`, detects `exit.json` atomically, verifies host
//!   crashes with exact start-time identity + race-closing `exit.json` re-check, and delivers
//!   atomic `stop.json` requests.
//! - Persists every state change into the v205 `engine_event` table (when DB-backed), broadcasts
//!   live `ipc::RoleEvent` pushes, and records `run_host_event_lag_ms` in `EngineMetrics`.
//! - Exposes `handle_supervision_route` matching `ipc::RoleRouter` for clean post-Slice-1 wiring.

use crate::db::{EngineDb, WritePriority};
use crate::ipc::{Role, RoleEvent};
use crate::liveness::{
    now_iso_utc, process_gone, prove_run_absent, verify_process_liveness, AbsenceProof, GoneReason,
    HostAbsenceState, MachineContext, ProcessLiveness, ProcessProbe, RunAbsenceInput,
};
use crate::metrics::EngineMetrics;
use crate::runhost_watch::{
    inspect_run_host, list_run_host_records, parse_run_pointer_filename, read_run_host_events,
    read_run_host_exit, read_run_host_spec, read_runner_process_record,
    recorded_holder_proved_gone, run_host_events_path, run_host_pointer_path, run_hosts_root,
    runner_process_file, verify_private_dir, write_run_host_stop, HolderGoneProof,
    InspectedRunHost, ParseSpecResult, RunHostExitRecord, RunHostRecord, RunHostWatcher,
    RunnerHolder, StopMode, StorageError, WatchEvent, WatchEventKind, WatchHandle, WatchTargetKind,
    RUNNER_PROCESS_DIR,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, oneshot, watch};

pub const DEFAULT_SAFETY_LIVENESS_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub state_dir: PathBuf,
    pub machine: MachineContext,
    /// Low-frequency safety backstop for native process liveness checks (NOT 80 ms polling!).
    pub safety_liveness_interval: Duration,
}

impl SupervisorConfig {
    pub fn new(state_dir: PathBuf, machine: MachineContext) -> Self {
        Self {
            state_dir,
            machine,
            safety_liveness_interval: DEFAULT_SAFETY_LIVENESS_INTERVAL,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SupervisedStatus {
    Alive,
    Exited,
    Crashed,
    UnsupportedVersion,
    UntrustedStorage,
    HandedOff,
}

impl SupervisedStatus {
    pub fn is_terminal(self) -> bool {
        !matches!(self, SupervisedStatus::Alive)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackedRunSummary {
    pub run_id: i64,
    pub task_ref: i64,
    pub task_id: String,
    pub role: String,
    pub provider: String,
    pub pid: u32,
    pub started: String,
    pub runtime_dist: String,
    pub host_dir: String,
    pub last_seq: u64,
    pub status: SupervisedStatus,
    pub stop_requested: bool,
}

/// Structured engine event produced whenever a run-host or runner-process record changes state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupervisionEvent {
    pub seq: Option<i64>,
    pub kind: String,
    pub repo: Option<String>,
    pub task_ref: Option<i64>,
    pub run_id: Option<i64>,
    pub payload: Value,
    pub created_at: String,
}

impl SupervisionEvent {
    /// Convert into an `ipc::RoleEvent` ready to push over an inherited `socketpair` FD.
    pub fn to_role_event(&self) -> RoleEvent {
        let mut payload = self.payload.clone();
        if let (Some(seq), Some(obj)) = (self.seq, payload.as_object_mut()) {
            obj.entry("engineEventSeq").or_insert_with(|| json!(seq));
        }
        RoleEvent {
            event: self.kind.clone(),
            payload,
        }
    }
}

struct TrackedRun {
    record: RunHostRecord,
    host_dir: PathBuf,
    events_path: PathBuf,
    last_seq: u64,
    byte_offset: u64,
    status: SupervisedStatus,
    stop_requested: bool,
    dir_watch: Option<WatchHandle>,
    events_watch: Option<WatchHandle>,
    pid_watched: bool,
}

impl TrackedRun {
    fn summary(&self) -> TrackedRunSummary {
        TrackedRunSummary {
            run_id: self.record.run_id,
            task_ref: self.record.task_ref,
            task_id: self.record.task_id.clone(),
            role: self.record.role.clone(),
            provider: self.record.provider.clone(),
            pid: self.record.pid,
            started: self.record.started.clone(),
            runtime_dist: self.record.runtime_dist.clone(),
            host_dir: self.record.host_dir.clone(),
            last_seq: self.last_seq,
            status: self.status,
            stop_requested: self.stop_requested,
        }
    }
}

enum SupervisorCmd {
    Rescan {
        reply: oneshot::Sender<Vec<TrackedRunSummary>>,
    },
    ListRuns {
        reply: oneshot::Sender<Vec<TrackedRunSummary>>,
    },
    InspectRun {
        run_id: i64,
        reply: oneshot::Sender<InspectedRunHost>,
    },
    RequestStop {
        run_id: i64,
        reason: String,
        mode: StopMode,
        reply: oneshot::Sender<Result<(), String>>,
    },
    Handoff {
        reply: oneshot::Sender<Vec<i64>>,
    },
    ProveAbsence {
        input: Box<RunAbsenceInput>,
        reply: oneshot::Sender<AbsenceProof>,
    },
    ProveHolderGone {
        database_file: PathBuf,
        holder: RunnerHolder,
        host: String,
        reply: oneshot::Sender<HolderGoneProof>,
    },
}

/// Async handle to a running `RunHostSupervisor` actor.
#[derive(Clone)]
pub struct SupervisionHandle {
    cmd_tx: mpsc::Sender<SupervisorCmd>,
    event_tx: broadcast::Sender<SupervisionEvent>,
    stop_tx: watch::Sender<bool>,
    probe: Arc<dyn ProcessProbe>,
    state_dir: PathBuf,
}

impl SupervisionHandle {
    pub fn subscribe(&self) -> broadcast::Receiver<SupervisionEvent> {
        self.event_tx.subscribe()
    }

    /// Spawn a lightweight forwarder converting `SupervisionEvent`s into `ipc::RoleEvent`s
    /// for direct attachment to `ipc::serve_role_stream`'s `extra_events` channel.
    pub fn subscribe_role_events(&self) -> mpsc::Receiver<RoleEvent> {
        let mut rx = self.event_tx.subscribe();
        let mut stop = self.stop_tx.subscribe();
        let (tx, out_rx) = mpsc::channel(256);
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.changed() => {
                        if *stop.borrow() { break; }
                    }
                    ev = rx.recv() => {
                        match ev {
                            Ok(e) => {
                                if tx.send(e.to_role_event()).await.is_err() {
                                    break;
                                }
                            }
                            Err(broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(broadcast::error::RecvError::Closed) => break,
                        }
                    }
                }
            }
        });
        out_rx
    }

    pub async fn rescan(&self) -> Result<Vec<TrackedRunSummary>, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::Rescan { reply: tx })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub async fn list_runs(&self) -> Result<Vec<TrackedRunSummary>, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::ListRuns { reply: tx })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub async fn inspect_run(&self, run_id: i64) -> Result<InspectedRunHost, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::InspectRun { run_id, reply: tx })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub async fn request_stop(
        &self,
        run_id: i64,
        reason: impl Into<String>,
        mode: StopMode,
    ) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::RequestStop {
                run_id,
                reason: reason.into(),
                mode,
                reply: tx,
            })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())?
    }

    /// Stop tailing all live run hosts cleanly without writing `stop.json` or signalling any host.
    /// Used during drained updates so running agents survive worker/engine restarts intact.
    pub async fn handoff(&self) -> Result<Vec<i64>, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::Handoff { reply: tx })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub async fn prove_absence(&self, input: RunAbsenceInput) -> Result<AbsenceProof, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::ProveAbsence {
                input: Box::new(input),
                reply: tx,
            })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub async fn prove_holder_gone(
        &self,
        database_file: PathBuf,
        holder: RunnerHolder,
        host: String,
    ) -> Result<HolderGoneProof, String> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(SupervisorCmd::ProveHolderGone {
                database_file,
                holder,
                host,
                reply: tx,
            })
            .await
            .map_err(|_| "run-host supervisor closed".to_string())?;
        rx.await
            .map_err(|_| "run-host supervisor dropped reply".to_string())
    }

    pub fn probe(&self) -> &Arc<dyn ProcessProbe> {
        &self.probe
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn shutdown(&self) {
        let _ = self.stop_tx.send(true);
    }
}

pub struct RunHostSupervisor {
    config: SupervisorConfig,
    db: Option<Arc<EngineDb>>,
    metrics: Arc<EngineMetrics>,
    probe: Arc<dyn ProcessProbe>,
    watcher: RunHostWatcher,
    event_tx: broadcast::Sender<SupervisionEvent>,
    runs: HashMap<i64, TrackedRun>,
    state_dir_watch: Option<WatchHandle>,
    run_hosts_root_watch: Option<WatchHandle>,
    runner_procs_root_watch: Option<WatchHandle>,
    reported_untrusted_root: bool,
    handed_off: bool,
}

impl RunHostSupervisor {
    /// Start the event-driven supervision actor on the current Tokio runtime.
    pub fn spawn(
        config: SupervisorConfig,
        db: Option<Arc<EngineDb>>,
        metrics: Arc<EngineMetrics>,
        probe: Arc<dyn ProcessProbe>,
    ) -> Result<(SupervisionHandle, tokio::task::JoinHandle<()>), String> {
        let (watcher, watch_rx) = RunHostWatcher::spawn()?;
        let (cmd_tx, cmd_rx) = mpsc::channel(128);
        let (event_tx, _) = broadcast::channel(512);
        let (stop_tx, stop_rx) = watch::channel(false);

        let handle = SupervisionHandle {
            cmd_tx,
            event_tx: event_tx.clone(),
            stop_tx,
            probe: probe.clone(),
            state_dir: config.state_dir.clone(),
        };

        let mut actor = Self {
            config,
            db,
            metrics,
            probe,
            watcher,
            event_tx,
            runs: HashMap::new(),
            state_dir_watch: None,
            run_hosts_root_watch: None,
            runner_procs_root_watch: None,
            reported_untrusted_root: false,
            handed_off: false,
        };

        let task = tokio::spawn(async move {
            actor.run(watch_rx, cmd_rx, stop_rx).await;
        });

        Ok((handle, task))
    }

    async fn run(
        &mut self,
        mut watch_rx: mpsc::Receiver<WatchEvent>,
        mut cmd_rx: mpsc::Receiver<SupervisorCmd>,
        mut stop_rx: watch::Receiver<bool>,
    ) {
        self.ensure_root_watches().await;
        self.scan_run_hosts_root().await;

        let mut safety_tick = tokio::time::interval(self.config.safety_liveness_interval);
        safety_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let _ = safety_tick.tick().await;

        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() {
                        break;
                    }
                }
                maybe_ev = watch_rx.recv() => {
                    let Some(ev) = maybe_ev else { break };
                    self.handle_watch_event(ev).await;
                }
                maybe_cmd = cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { break };
                    self.handle_command(cmd).await;
                }
                _ = safety_tick.tick() => {
                    if !self.handed_off {
                        self.ensure_root_watches().await;
                        self.check_active_runs_liveness().await;
                    }
                }
            }
        }

        self.unwatch_all();
        self.watcher.shutdown();
    }

    async fn handle_command(&mut self, cmd: SupervisorCmd) {
        match cmd {
            SupervisorCmd::Rescan { reply } => {
                if !self.handed_off {
                    self.ensure_root_watches().await;
                    self.scan_run_hosts_root().await;
                    self.check_active_runs_liveness().await;
                }
                let _ = reply.send(self.summaries());
            }
            SupervisorCmd::ListRuns { reply } => {
                let _ = reply.send(self.summaries());
            }
            SupervisorCmd::InspectRun { run_id, reply } => {
                let res = inspect_run_host(&self.config.state_dir, run_id, self.probe.as_ref());
                let _ = reply.send(res);
            }
            SupervisorCmd::RequestStop {
                run_id,
                reason,
                mode,
                reply,
            } => {
                let res = self.request_stop_inner(run_id, &reason, mode).await;
                let _ = reply.send(res);
            }
            SupervisorCmd::Handoff { reply } => {
                let handed = self.handoff_inner().await;
                let _ = reply.send(handed);
            }
            SupervisorCmd::ProveAbsence { input, reply } => {
                let mut filled = *input;
                // Automatically resolve HostAbsenceState from private storage when caller left it unchecked.
                if matches!(filled.host_record, HostAbsenceState::Unchecked) {
                    filled.host_record = self.host_absence_state(filled.run_id);
                }
                let proof = prove_run_absent(&filled, &self.config.machine, self.probe.as_ref());
                let _ = reply.send(proof);
            }
            SupervisorCmd::ProveHolderGone {
                database_file,
                holder,
                host,
                reply,
            } => {
                let proof = match runner_process_file(&database_file, &holder.name) {
                    Ok(file) => recorded_holder_proved_gone(
                        &file,
                        &holder,
                        &host,
                        &self.config.machine,
                        self.probe.as_ref(),
                    ),
                    Err(err) => HolderGoneProof::NotGone {
                        why: format!("could not resolve runner process file: {err}"),
                    },
                };
                let _ = reply.send(proof);
            }
        }
    }

    fn host_absence_state(&self, run_id: i64) -> HostAbsenceState {
        match inspect_run_host(&self.config.state_dir, run_id, self.probe.as_ref()) {
            InspectedRunHost::Alive { record, .. } => HostAbsenceState::Alive { pid: record.pid },
            InspectedRunHost::Exited { .. } => HostAbsenceState::Exited { run_id },
            InspectedRunHost::UnsupportedVersion { message, .. } => {
                HostAbsenceState::UnsupportedVersion { message }
            }
            InspectedRunHost::UntrustedStorage { reason } => {
                HostAbsenceState::UntrustedOrUnreadable { reason }
            }
            InspectedRunHost::Crashed { record, reason } => HostAbsenceState::Crashed {
                pid: record.pid,
                reason,
            },
            InspectedRunHost::NoHost => HostAbsenceState::NoRecordInPrivateDir,
        }
    }

    async fn handle_watch_event(&mut self, ev: WatchEvent) {
        if self.handed_off {
            return;
        }
        let lag_ms = ev.observed_at.elapsed().as_millis() as u64;
        self.metrics.record_run_host_event_lag_ms(lag_ms);

        match ev.kind {
            WatchEventKind::QueueOverflow => {
                self.ensure_root_watches().await;
                self.scan_run_hosts_root().await;
                self.check_active_runs_liveness().await;
            }
            WatchEventKind::ProcessExited { pid, run_id } => {
                if let Some(tracked) = self.runs.get_mut(&run_id) {
                    if tracked.record.pid == pid {
                        tracked.pid_watched = false;
                    }
                }
                self.advance_run(run_id, Some(ev.observed_at)).await;
            }
            WatchEventKind::PathDeletedOrRenamed => match ev.target {
                Some(WatchTargetKind::RunHostsRoot) => {
                    self.run_hosts_root_watch = None;
                    self.ensure_root_watches().await;
                    self.scan_run_hosts_root().await;
                }
                Some(WatchTargetKind::RunnerProcessesRoot) => {
                    self.runner_procs_root_watch = None;
                    self.ensure_root_watches().await;
                    self.emit_runner_process_changed(ev.path, ev.file_name)
                        .await;
                }
                Some(WatchTargetKind::RunHostDir { run_id }) => {
                    if let Some(t) = self.runs.get_mut(&run_id) {
                        t.dir_watch = None;
                    }
                    self.advance_run(run_id, Some(ev.observed_at)).await;
                }
                Some(WatchTargetKind::RunHostEventsFile { run_id }) => {
                    if let Some(t) = self.runs.get_mut(&run_id) {
                        t.events_watch = None;
                    }
                    self.advance_run(run_id, Some(ev.observed_at)).await;
                }
                None => {}
            },
            WatchEventKind::PathChanged => match ev.target {
                Some(WatchTargetKind::RunHostsRoot) => {
                    self.ensure_root_watches().await;
                    if let Some(ref name) = ev.file_name {
                        if let Some(run_id) = parse_run_pointer_filename(name) {
                            self.discover_or_refresh_run(run_id).await;
                            return;
                        }
                    }
                    self.scan_run_hosts_root().await;
                }
                Some(WatchTargetKind::RunnerProcessesRoot) => {
                    self.emit_runner_process_changed(ev.path, ev.file_name)
                        .await;
                }
                Some(WatchTargetKind::RunHostDir { run_id })
                | Some(WatchTargetKind::RunHostEventsFile { run_id }) => {
                    self.advance_run(run_id, Some(ev.observed_at)).await;
                }
                None => {}
            },
        }
    }

    async fn ensure_root_watches(&mut self) {
        let state_real = std::fs::canonicalize(&self.config.state_dir)
            .unwrap_or_else(|_| self.config.state_dir.clone());
        if self.state_dir_watch.is_none() && state_real.is_dir() {
            if let Ok(h) = self
                .watcher
                .watch_path(state_real.clone(), WatchTargetKind::RunHostsRoot)
            {
                self.state_dir_watch = Some(h);
            }
        }

        let rh_root = run_hosts_root(&self.config.state_dir);
        match verify_private_dir(&rh_root) {
            Ok(real) => {
                self.reported_untrusted_root = false;
                if self.run_hosts_root_watch.is_none() {
                    if let Ok(h) = self.watcher.watch_path(real, WatchTargetKind::RunHostsRoot) {
                        self.run_hosts_root_watch = Some(h);
                    }
                }
            }
            Err(StorageError::NotFound) => {
                self.reported_untrusted_root = false;
            }
            Err(err) => {
                if !self.reported_untrusted_root {
                    self.reported_untrusted_root = true;
                    self.emit_event(
                        "run_host.untrusted_storage",
                        None,
                        None,
                        None,
                        json!({
                            "path": rh_root.display().to_string(),
                            "reason": err.to_string(),
                        }),
                    )
                    .await;
                }
            }
        }

        let rp_root = state_real.join(RUNNER_PROCESS_DIR);
        if self.runner_procs_root_watch.is_none() {
            if let Ok(real) = verify_private_dir(&rp_root) {
                if let Ok(h) = self
                    .watcher
                    .watch_path(real, WatchTargetKind::RunnerProcessesRoot)
                {
                    self.runner_procs_root_watch = Some(h);
                }
            }
        }
    }

    async fn scan_run_hosts_root(&mut self) {
        let root = run_hosts_root(&self.config.state_dir);
        let run_ids: Vec<i64> = match list_run_host_records(&self.config.state_dir) {
            Ok(records) => records.into_iter().map(|r| r.run_id).collect(),
            Err(err) => {
                if !self.reported_untrusted_root {
                    self.reported_untrusted_root = true;
                    self.emit_event(
                        "run_host.untrusted_storage",
                        None,
                        None,
                        None,
                        json!({
                            "path": root.display().to_string(),
                            "reason": err.to_string(),
                        }),
                    )
                    .await;
                }
                return;
            }
        };

        // Also inspect any `run-<digits>.json` entry that failed strict validation (e.g. symlink /
        // bad permissions) so tampering emits `run_host.untrusted_storage` instead of vanishing silently!
        if let Ok(entries) = std::fs::read_dir(&root) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(text) = name.to_str() else { continue };
                let Some(run_id) = parse_run_pointer_filename(text) else {
                    continue;
                };
                if !run_ids.contains(&run_id) && !self.runs.contains_key(&run_id) {
                    self.discover_or_refresh_run(run_id).await;
                }
            }
        }

        for run_id in run_ids {
            self.discover_or_refresh_run(run_id).await;
        }
    }

    async fn discover_or_refresh_run(&mut self, run_id: i64) {
        if let Some(existing) = self.runs.get(&run_id) {
            if existing.status.is_terminal() {
                return;
            }
            self.advance_run(run_id, None).await;
            return;
        }

        match inspect_run_host(&self.config.state_dir, run_id, self.probe.as_ref()) {
            InspectedRunHost::NoHost => {}
            InspectedRunHost::UntrustedStorage { reason } => {
                let ptr = run_host_pointer_path(&self.config.state_dir, run_id);
                self.emit_event(
                    "run_host.untrusted_storage",
                    None,
                    None,
                    Some(run_id),
                    json!({
                        "runId": run_id,
                        "path": ptr.display().to_string(),
                        "reason": reason,
                    }),
                )
                .await;
            }
            InspectedRunHost::UnsupportedVersion { record, message } => {
                let record = *record;
                let task_ref = record.task_ref;
                let task_id = record.task_id.clone();
                self.insert_terminal_record(record, SupervisedStatus::UnsupportedVersion);
                self.emit_event(
                    "run_host.unsupported_version",
                    None,
                    Some(task_ref),
                    Some(run_id),
                    json!({
                        "runId": run_id,
                        "taskRef": task_ref,
                        "taskId": task_id,
                        "message": message,
                    }),
                )
                .await;
            }
            InspectedRunHost::Exited { record, exit, .. } => {
                let record = *record;
                let host_dir = PathBuf::from(&record.host_dir);
                let events_path = run_host_events_path(&host_dir);
                let mut tracked = TrackedRun {
                    last_seq: record.last_seq,
                    record,
                    host_dir,
                    events_path,
                    byte_offset: 0,
                    status: SupervisedStatus::Alive,
                    stop_requested: false,
                    dir_watch: None,
                    events_watch: None,
                    pid_watched: false,
                };
                let drained = self.drain_events_for(&mut tracked).await;
                let _ = drained;
                tracked.status = SupervisedStatus::Exited;
                let last_seq = tracked.last_seq;
                let task_ref = tracked.record.task_ref;
                let task_id = tracked.record.task_id.clone();
                self.runs.insert(run_id, tracked);
                self.emit_exit_event(run_id, task_ref, &task_id, last_seq, &exit)
                    .await;
            }
            InspectedRunHost::Crashed { record, reason } => {
                let record = *record;
                let host_dir = PathBuf::from(&record.host_dir);
                let events_path = run_host_events_path(&host_dir);
                let mut tracked = TrackedRun {
                    last_seq: record.last_seq,
                    record,
                    host_dir,
                    events_path,
                    byte_offset: 0,
                    status: SupervisedStatus::Alive,
                    stop_requested: false,
                    dir_watch: None,
                    events_watch: None,
                    pid_watched: false,
                };
                let _ = self.drain_events_for(&mut tracked).await;
                tracked.status = SupervisedStatus::Crashed;
                let pid = tracked.record.pid;
                let task_ref = tracked.record.task_ref;
                let task_id = tracked.record.task_id.clone();
                let last_seq = tracked.last_seq;
                self.runs.insert(run_id, tracked);
                self.emit_crash_event(run_id, task_ref, &task_id, pid, last_seq, &reason)
                    .await;
            }
            InspectedRunHost::Alive { record, .. } => {
                let record = *record;
                let host_dir = PathBuf::from(&record.host_dir);
                let events_path = run_host_events_path(&host_dir);
                let dir_watch = self
                    .watcher
                    .watch_path(host_dir.clone(), WatchTargetKind::RunHostDir { run_id })
                    .ok();
                let events_watch = if events_path.exists() {
                    self.watcher
                        .watch_path(
                            events_path.clone(),
                            WatchTargetKind::RunHostEventsFile { run_id },
                        )
                        .ok()
                } else {
                    None
                };
                let pid_watched = self.watcher.watch_pid(record.pid, run_id).is_ok();

                let adopted_payload = json!({
                    "runId": record.run_id,
                    "taskRef": record.task_ref,
                    "taskId": record.task_id,
                    "pid": record.pid,
                    "started": record.started,
                    "runtimeDist": record.runtime_dist,
                    "role": record.role,
                    "provider": record.provider,
                    "lastSeq": record.last_seq,
                });
                let task_ref = record.task_ref;

                let mut tracked = TrackedRun {
                    last_seq: record.last_seq,
                    record,
                    host_dir,
                    events_path,
                    byte_offset: 0,
                    status: SupervisedStatus::Alive,
                    stop_requested: false,
                    dir_watch,
                    events_watch,
                    pid_watched,
                };
                self.emit_event(
                    "run_host.adopted",
                    None,
                    Some(task_ref),
                    Some(run_id),
                    adopted_payload,
                )
                .await;
                let _ = self.drain_events_for(&mut tracked).await;
                self.runs.insert(run_id, tracked);
                // Immediately check whether exit.json arrived during watch setup.
                self.advance_run(run_id, None).await;
            }
        }
    }

    async fn advance_run(&mut self, run_id: i64, observed_at: Option<Instant>) {
        let Some(mut tracked) = self.runs.remove(&run_id) else {
            return;
        };
        if tracked.status.is_terminal() {
            self.runs.insert(run_id, tracked);
            return;
        }

        // Attach missing watches if hostDir/events.jsonl appeared after initial discovery.
        if tracked.dir_watch.is_none() && tracked.host_dir.is_dir() {
            tracked.dir_watch = self
                .watcher
                .watch_path(
                    tracked.host_dir.clone(),
                    WatchTargetKind::RunHostDir { run_id },
                )
                .ok();
        }
        if tracked.events_watch.is_none() && tracked.events_path.exists() {
            tracked.events_watch = self
                .watcher
                .watch_path(
                    tracked.events_path.clone(),
                    WatchTargetKind::RunHostEventsFile { run_id },
                )
                .ok();
        }

        // 1. Always drain newly appended events.jsonl lines first.
        let drain_res = self.drain_events_for(&mut tracked).await;
        if let Err(StorageError::Untrusted(reason)) = drain_res {
            self.unwatch_run(&mut tracked);
            tracked.status = SupervisedStatus::UntrustedStorage;
            let task_ref = tracked.record.task_ref;
            let path = tracked.events_path.display().to_string();
            self.runs.insert(run_id, tracked);
            self.emit_event(
                "run_host.untrusted_storage",
                None,
                Some(task_ref),
                Some(run_id),
                json!({ "runId": run_id, "path": path, "reason": reason }),
            )
            .await;
            return;
        }

        // 2. Check for a valid exit.json matching run_id and spec_digest.
        if let Some(exit) = self.read_matching_exit(&tracked) {
            let _ = self.drain_events_for(&mut tracked).await;
            self.unwatch_run(&mut tracked);
            tracked.status = SupervisedStatus::Exited;
            let task_ref = tracked.record.task_ref;
            let task_id = tracked.record.task_id.clone();
            let last_seq = tracked.last_seq;
            if let Some(obs) = observed_at {
                self.metrics
                    .record_run_host_event_lag_ms(obs.elapsed().as_millis() as u64);
            }
            self.runs.insert(run_id, tracked);
            self.emit_exit_event(run_id, task_ref, &task_id, last_seq, &exit)
                .await;
            return;
        }

        // 3. Verify host process liveness by exact start identity.
        //    Alive or Unknown (e.g. EPERM) keeps tracking (fail closed!).
        match verify_process_liveness(
            tracked.record.pid,
            &tracked.record.started,
            self.probe.as_ref(),
        ) {
            ProcessLiveness::Alive | ProcessLiveness::Unknown { .. } => {
                // Also verify spec.json wasn't corrupted or swapped underneath.
                if let ParseSpecResult::Ok { digest, .. } =
                    read_run_host_spec(Path::new(&tracked.record.spec_path))
                {
                    if digest != tracked.record.spec_digest {
                        self.unwatch_run(&mut tracked);
                        tracked.status = SupervisedStatus::Crashed;
                        let pid = tracked.record.pid;
                        let task_ref = tracked.record.task_ref;
                        let task_id = tracked.record.task_id.clone();
                        let last_seq = tracked.last_seq;
                        self.runs.insert(run_id, tracked);
                        self.emit_crash_event(
                            run_id,
                            task_ref,
                            &task_id,
                            pid,
                            last_seq,
                            "Run-host spec digest changed unexpectedly.",
                        )
                        .await;
                        return;
                    }
                }
                self.runs.insert(run_id, tracked);
            }
            ProcessLiveness::ProvenGone { reason } => {
                // Drain events and re-check exit.json once after observing exit to close the
                // race between the host renaming exit.json and exiting!
                let _ = self.drain_events_for(&mut tracked).await;
                if let Some(exit_after) = self.read_matching_exit(&tracked) {
                    self.unwatch_run(&mut tracked);
                    tracked.status = SupervisedStatus::Exited;
                    let task_ref = tracked.record.task_ref;
                    let task_id = tracked.record.task_id.clone();
                    let last_seq = tracked.last_seq;
                    self.runs.insert(run_id, tracked);
                    self.emit_exit_event(run_id, task_ref, &task_id, last_seq, &exit_after)
                        .await;
                    return;
                }

                self.unwatch_run(&mut tracked);
                tracked.status = SupervisedStatus::Crashed;
                let pid = tracked.record.pid;
                let task_ref = tracked.record.task_ref;
                let task_id = tracked.record.task_id.clone();
                let last_seq = tracked.last_seq;
                let detail = match reason {
                    GoneReason::NoSuchProcess => {
                        format!("Run host process {pid} exited without writing an exit record.")
                    }
                    GoneReason::IdentityMismatch { recorded, observed } => format!(
                        "Run host process {pid} was replaced by a reused PID (recorded {recorded}, observed {observed}) without writing an exit record."
                    ),
                };
                self.runs.insert(run_id, tracked);
                self.emit_crash_event(run_id, task_ref, &task_id, pid, last_seq, &detail)
                    .await;
            }
        }
    }

    async fn check_active_runs_liveness(&mut self) {
        let active_ids: Vec<i64> = self
            .runs
            .iter()
            .filter(|(_, t)| t.status == SupervisedStatus::Alive)
            .map(|(&id, _)| id)
            .collect();
        for run_id in active_ids {
            self.advance_run(run_id, None).await;
        }
    }

    async fn drain_events_for(&self, tracked: &mut TrackedRun) -> Result<usize, StorageError> {
        let read =
            read_run_host_events(&tracked.events_path, tracked.last_seq, tracked.byte_offset)?;
        tracked.byte_offset = read.next_byte_offset;
        if read.events.is_empty() {
            return Ok(0);
        }
        let count = read.events.len();
        tracked.last_seq = read.last_seq;
        for ev in read.events {
            self.emit_event(
                "run_host.event",
                None,
                Some(tracked.record.task_ref),
                Some(tracked.record.run_id),
                json!({
                    "runId": tracked.record.run_id,
                    "taskRef": tracked.record.task_ref,
                    "taskId": tracked.record.task_id,
                    "seq": ev.seq,
                    "at": ev.at,
                    "eventKind": ev.kind,
                    "event": ev.raw,
                }),
            )
            .await;
        }
        Ok(count)
    }

    fn read_matching_exit(&self, tracked: &TrackedRun) -> Option<RunHostExitRecord> {
        let exit = read_run_host_exit(&tracked.host_dir).ok()?;
        if exit.run_id == tracked.record.run_id && exit.spec_digest == tracked.record.spec_digest {
            Some(exit)
        } else {
            None
        }
    }

    async fn request_stop_inner(
        &mut self,
        run_id: i64,
        reason: &str,
        mode: StopMode,
    ) -> Result<(), String> {
        let (host_dir, task_ref, task_id) = if let Some(tracked) = self.runs.get_mut(&run_id) {
            tracked.stop_requested = true;
            (
                tracked.host_dir.clone(),
                Some(tracked.record.task_ref),
                tracked.record.task_id.clone(),
            )
        } else {
            match inspect_run_host(&self.config.state_dir, run_id, self.probe.as_ref()) {
                InspectedRunHost::Alive { record, .. }
                | InspectedRunHost::UnsupportedVersion { record, .. } => (
                    PathBuf::from(&record.host_dir),
                    Some(record.task_ref),
                    record.task_id,
                ),
                other => {
                    return Err(format!(
                        "cannot stop run #{run_id}: host is not active ({other:?})"
                    ));
                }
            }
        };

        write_run_host_stop(&host_dir, reason, mode).map_err(|e| e.to_string())?;
        self.emit_event(
            "run_host.stop_requested",
            None,
            task_ref,
            Some(run_id),
            json!({
                "runId": run_id,
                "taskRef": task_ref,
                "taskId": task_id,
                "reason": reason,
                "mode": mode,
            }),
        )
        .await;
        Ok(())
    }

    async fn handoff_inner(&mut self) -> Vec<i64> {
        self.handed_off = true;
        let active_ids: Vec<i64> = self
            .runs
            .iter()
            .filter(|(_, t)| t.status == SupervisedStatus::Alive)
            .map(|(&id, _)| id)
            .collect();
        let mut handed = Vec::new();
        for run_id in active_ids {
            if let Some(mut tracked) = self.runs.remove(&run_id) {
                self.unwatch_run(&mut tracked);
                tracked.status = SupervisedStatus::HandedOff;
                let task_ref = tracked.record.task_ref;
                let task_id = tracked.record.task_id.clone();
                let last_seq = tracked.last_seq;
                let pid = tracked.record.pid;
                self.runs.insert(run_id, tracked);
                self.emit_event(
                    "run_host.handed_off",
                    None,
                    Some(task_ref),
                    Some(run_id),
                    json!({
                        "runId": run_id,
                        "taskRef": task_ref,
                        "taskId": task_id,
                        "pid": pid,
                        "lastSeq": last_seq,
                    }),
                )
                .await;
                handed.push(run_id);
            }
        }
        handed.sort_unstable();
        handed
    }

    async fn emit_exit_event(
        &self,
        run_id: i64,
        task_ref: i64,
        task_id: &str,
        last_seq: u64,
        exit: &RunHostExitRecord,
    ) {
        self.emit_event(
            "run_host.exited",
            None,
            Some(task_ref),
            Some(run_id),
            json!({
                "runId": run_id,
                "taskRef": task_ref,
                "taskId": task_id,
                "lastSeq": last_seq,
                "exit": {
                    "code": exit.code,
                    "timedOut": exit.timed_out,
                    "notFound": exit.not_found,
                    "stopped": exit.stopped,
                    "stoppedByPlane": exit.stopped_by_plane,
                    "sessionId": exit.session_id,
                    "lastSeq": exit.last_seq,
                    "finishedAt": exit.finished_at,
                    "error": exit.error,
                    "egressCounts": exit.egress_counts,
                },
            }),
        )
        .await;
    }

    async fn emit_crash_event(
        &self,
        run_id: i64,
        task_ref: i64,
        task_id: &str,
        pid: u32,
        last_seq: u64,
        reason: &str,
    ) {
        self.emit_event(
            "run_host.crashed",
            None,
            Some(task_ref),
            Some(run_id),
            json!({
                "runId": run_id,
                "taskRef": task_ref,
                "taskId": task_id,
                "pid": pid,
                "lastSeq": last_seq,
                "reason": reason,
            }),
        )
        .await;
    }

    async fn emit_runner_process_changed(
        &self,
        dir_path: Option<PathBuf>,
        file_name: Option<String>,
    ) {
        let changed_file = match (dir_path.as_ref(), file_name.as_ref()) {
            (Some(dir), Some(name)) => Some(dir.join(name)),
            _ => None,
        };
        let (runner, runners, valid) = match changed_file.as_ref() {
            Some(file) => match read_runner_process_record(file) {
                Ok(rec) => (Some(rec.runner.clone()), vec![rec.runner], true),
                Err(_) => (None, Vec::new(), false),
            },
            None => {
                // On macOS kqueue, directory NOTE_WRITE omits the child filename; scan valid records.
                let mut found = Vec::new();
                if let Some(ref dir) = dir_path {
                    if let Ok(entries) = std::fs::read_dir(dir) {
                        for entry in entries.flatten() {
                            if let Ok(rec) = read_runner_process_record(&entry.path()) {
                                found.push(rec.runner);
                            }
                        }
                    }
                }
                found.sort();
                let single = if found.len() == 1 {
                    found.first().cloned()
                } else {
                    None
                };
                let ok = !found.is_empty();
                (single, found, ok)
            }
        };
        self.emit_event(
            "runner_process.changed",
            None,
            None,
            None,
            json!({
                "path": changed_file.or(dir_path).map(|p| p.display().to_string()),
                "fileName": file_name,
                "runner": runner,
                "runners": runners,
                "valid": valid,
            }),
        )
        .await;
    }

    async fn emit_event(
        &self,
        kind: &str,
        repo: Option<String>,
        task_ref: Option<i64>,
        run_id: Option<i64>,
        payload: Value,
    ) {
        let created_at = now_iso_utc();
        let seq = if let Some(ref db) = self.db {
            let kind_owned = kind.to_string();
            let repo_owned = repo.clone();
            let payload_str = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_string());
            let created_owned = created_at.clone();
            db.write_immediate(WritePriority::P1, move |txn| {
                let has_table: bool = txn
                    .query_row(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'engine_event'",
                        [],
                        |_| Ok(true),
                    )
                    .unwrap_or(false);
                if !has_table {
                    return Ok(None);
                }
                txn.execute(
                    "INSERT INTO engine_event (kind, repo, task_ref, run_id, payload_json, created_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    rusqlite::params![
                        kind_owned,
                        repo_owned,
                        task_ref,
                        run_id,
                        payload_str,
                        created_owned
                    ],
                )
                .map_err(|e| format!("insert engine_event: {e}"))?;
                Ok(Some(txn.last_insert_rowid()))
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };

        let _ = self.event_tx.send(SupervisionEvent {
            seq,
            kind: kind.to_string(),
            repo,
            task_ref,
            run_id,
            payload,
            created_at,
        });
    }

    fn insert_terminal_record(&mut self, record: RunHostRecord, status: SupervisedStatus) {
        let run_id = record.run_id;
        let host_dir = PathBuf::from(&record.host_dir);
        let events_path = run_host_events_path(&host_dir);
        self.runs.insert(
            run_id,
            TrackedRun {
                last_seq: record.last_seq,
                record,
                host_dir,
                events_path,
                byte_offset: 0,
                status,
                stop_requested: false,
                dir_watch: None,
                events_watch: None,
                pid_watched: false,
            },
        );
    }

    fn summaries(&self) -> Vec<TrackedRunSummary> {
        let mut out: Vec<TrackedRunSummary> = self.runs.values().map(TrackedRun::summary).collect();
        out.sort_by_key(|r| r.run_id);
        out
    }

    fn unwatch_run(&self, tracked: &mut TrackedRun) {
        if let Some(h) = tracked.dir_watch.take() {
            self.watcher.unwatch(h);
        }
        if let Some(h) = tracked.events_watch.take() {
            self.watcher.unwatch(h);
        }
        if tracked.pid_watched {
            tracked.pid_watched = false;
            self.watcher.unwatch_pid(tracked.record.pid);
        }
    }

    fn unwatch_all(&mut self) {
        if let Some(h) = self.state_dir_watch.take() {
            self.watcher.unwatch(h);
        }
        if let Some(h) = self.run_hosts_root_watch.take() {
            self.watcher.unwatch(h);
        }
        if let Some(h) = self.runner_procs_root_watch.take() {
            self.watcher.unwatch(h);
        }
        let ids: Vec<i64> = self.runs.keys().copied().collect();
        for id in ids {
            if let Some(mut t) = self.runs.remove(&id) {
                self.unwatch_run(&mut t);
                self.runs.insert(id, t);
            }
        }
    }
}

// ---- Composable RoleRouter Handler (ready to plug into main.rs after Slice 1 merges) ----

/// Handle `/v1/supervise/*` and `/v1/liveness/*` requests with strict role isolation:
/// - `Role::Console` may read `GET /v1/supervise/runs` and `GET /v1/supervise/runs/:id`.
/// - `Role::Executor` may additionally stop, rescan, handoff, and run liveness/absence proofs.
pub async fn handle_supervision_route(
    role: Role,
    method: &str,
    path: &str,
    body: Value,
    handle: &SupervisionHandle,
) -> Option<(u16, Value)> {
    match (method, path) {
        ("GET", "/v1/supervise/runs") => match handle.list_runs().await {
            Ok(runs) => Some((200, json!({ "runs": runs }))),
            Err(err) => Some((500, json!({ "error": err }))),
        },
        ("POST", "/v1/supervise/rescan") if role == Role::Executor => match handle.rescan().await {
            Ok(runs) => Some((200, json!({ "runs": runs }))),
            Err(err) => Some((500, json!({ "error": err }))),
        },
        ("POST", "/v1/supervise/handoff") if role == Role::Executor => {
            match handle.handoff().await {
                Ok(handed_off) => Some((200, json!({ "handedOff": handed_off }))),
                Err(err) => Some((500, json!({ "error": err }))),
            }
        }
        ("POST", "/v1/liveness/process") if role == Role::Executor => {
            let Some(pid_u64) = body.get("pid").and_then(Value::as_u64) else {
                return Some((400, json!({ "error": "missing integer pid" })));
            };
            let Ok(pid) = u32::try_from(pid_u64) else {
                return Some((400, json!({ "error": "pid out of range" })));
            };
            if let Some(started) = body.get("started").and_then(Value::as_str) {
                let verdict = verify_process_liveness(pid, started, handle.probe().as_ref());
                let gone = process_gone(pid, started, handle.probe().as_ref());
                return Some((200, json!({ "verdict": verdict, "gone": gone })));
            }
            let identity = handle.probe().identity(pid, None);
            let info = handle.probe().inspect(pid);
            let existence = handle.probe().exists(pid);
            Some((
                200,
                json!({ "pid": pid, "existence": existence, "identity": identity, "info": info }),
            ))
        }
        ("POST", "/v1/liveness/prove-absence") if role == Role::Executor => {
            let input: RunAbsenceInput = match serde_json::from_value(body) {
                Ok(v) => v,
                Err(err) => {
                    return Some((400, json!({ "error": format!("invalid input: {err}") })))
                }
            };
            match handle.prove_absence(input).await {
                Ok(proof) => Some((
                    200,
                    serde_json::to_value(proof).unwrap_or_else(|_| json!({})),
                )),
                Err(err) => Some((500, json!({ "error": err }))),
            }
        }
        ("POST", "/v1/liveness/prove-holder-gone") if role == Role::Executor => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Req {
                database_file: String,
                holder: RunnerHolder,
                host: String,
            }
            let req: Req = match serde_json::from_value(body) {
                Ok(v) => v,
                Err(err) => {
                    return Some((400, json!({ "error": format!("invalid input: {err}") })))
                }
            };
            match handle
                .prove_holder_gone(PathBuf::from(req.database_file), req.holder, req.host)
                .await
            {
                Ok(proof) => Some((
                    200,
                    serde_json::to_value(proof).unwrap_or_else(|_| json!({})),
                )),
                Err(err) => Some((500, json!({ "error": err }))),
            }
        }
        _ => {
            if let Some(rest) = path.strip_prefix("/v1/supervise/runs/") {
                if method == "GET" && !rest.contains('/') {
                    let Ok(run_id) = rest.parse::<i64>() else {
                        return Some((400, json!({ "error": "invalid run id" })));
                    };
                    return match handle.inspect_run(run_id).await {
                        Ok(inspected) => Some((200, inspected_to_json(&inspected))),
                        Err(err) => Some((500, json!({ "error": err }))),
                    };
                }
                if method == "POST" && role == Role::Executor {
                    if let Some(id_str) = rest.strip_suffix("/stop") {
                        let Ok(run_id) = id_str.parse::<i64>() else {
                            return Some((400, json!({ "error": "invalid run id" })));
                        };
                        let reason = body
                            .get("reason")
                            .and_then(Value::as_str)
                            .unwrap_or("operator stop")
                            .to_string();
                        let mode = match body.get("mode").and_then(Value::as_str) {
                            Some("hard") => StopMode::Hard,
                            _ => StopMode::SafePoint,
                        };
                        return match handle.request_stop(run_id, reason, mode).await {
                            Ok(()) => Some((200, json!({ "ok": true, "runId": run_id }))),
                            Err(err) => Some((409, json!({ "error": err }))),
                        };
                    }
                }
            }
            None
        }
    }
}

fn inspected_to_json(inspected: &InspectedRunHost) -> Value {
    match inspected {
        InspectedRunHost::Alive { record, .. } => json!({ "status": "alive", "record": record }),
        InspectedRunHost::Exited { record, exit, .. } => {
            json!({ "status": "exited", "record": record, "exit": exit })
        }
        InspectedRunHost::Crashed { record, reason } => {
            json!({ "status": "crashed", "record": record, "reason": reason })
        }
        InspectedRunHost::UnsupportedVersion { record, message } => {
            json!({ "status": "unsupported-version", "record": record, "message": message })
        }
        InspectedRunHost::UntrustedStorage { reason } => {
            json!({ "status": "untrusted-storage", "reason": reason })
        }
        InspectedRunHost::NoHost => json!({ "status": "no-host" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::liveness::test_support::FakeProbe;
    use crate::liveness::{
        IdentityProvider, NativeProcessProbe, RunAbsenceMode, WorktreeAbsenceInput,
    };
    use crate::runhost_watch::{
        run_host_spec_path, run_host_stop_path, sha256_hex, write_atomic_private_bytes,
    };
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;

    const BOOT_A: &str = "0f6a3c1e-2b4d-4e5f-8a9b-0c1d2e3f4a5b";

    fn scratch_state_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("tr-sup-{label}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("mkdir");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
        let real = std::fs::canonicalize(dir).expect("canonicalize");
        let root = real.join("run-hosts");
        std::fs::create_dir(&root).expect("mkdir run-hosts");
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).expect("chmod 700");
        real
    }

    fn setup_host_fixture(
        state_dir: &Path,
        run_id: i64,
        pid: u32,
        started: &str,
        protocol_v: u32,
    ) -> (PathBuf, String) {
        let host_dir = run_hosts_root(state_dir).join(format!("run-{run_id}-abc12345"));
        std::fs::create_dir(&host_dir).expect("mkdir host_dir");
        std::fs::set_permissions(&host_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 700");
        let spec_path = run_host_spec_path(&host_dir);
        let spec_json = json!({
            "v": protocol_v,
            "runId": run_id,
            "runtimeDist": "/tmp/dist",
            "hostDir": host_dir.display().to_string(),
            "transport": "plain",
            "file": "/bin/echo",
            "args": ["hi"],
            "env": {},
            "secretEnv": [],
            "owner": format!("run-{run_id}"),
        });
        let spec_bytes = serde_json::to_vec_pretty(&spec_json).unwrap();
        write_atomic_private_bytes(&spec_path, &spec_bytes).expect("write spec");
        let digest = sha256_hex(&spec_bytes);

        let rec = json!({
            "v": 1,
            "runId": run_id,
            "hostDir": host_dir.display().to_string(),
            "specPath": spec_path.display().to_string(),
            "specDigest": digest,
            "runtimeDist": "/tmp/dist",
            "pid": pid,
            "started": started,
            "role": "builder",
            "provider": "claude",
            "model": null,
            "taskRef": 99,
            "taskId": format!("t-{run_id}"),
            "leaseId": format!("lease-{run_id}"),
            "branch": "task/test",
            "worktree": null,
            "phase": "build",
            "lastSeq": 0,
            "createdAt": "2026-12-08T00:00:00.000Z",
        });
        write_atomic_private_bytes(
            &run_host_pointer_path(state_dir, run_id),
            &serde_json::to_vec_pretty(&rec).unwrap(),
        )
        .expect("write pointer");
        (host_dir, digest)
    }

    async fn open_test_db(state_dir: &Path, metrics: Arc<EngineMetrics>) -> Arc<EngineDb> {
        let db_path = state_dir.join("orders.db");
        let db = EngineDb::open(&db_path, 2, metrics, false).expect("open db");
        db.write_immediate(WritePriority::P0, |txn| {
            txn.execute_batch(
                "CREATE TABLE engine_event (
                    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind         TEXT NOT NULL,
                    repo         TEXT,
                    task_ref     INTEGER,
                    run_id       INTEGER,
                    payload_json TEXT NOT NULL,
                    created_at   TEXT NOT NULL
                );",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .expect("create engine_event");
        db
    }

    async fn next_event_matching<F>(
        rx: &mut broadcast::Receiver<SupervisionEvent>,
        pred: F,
    ) -> SupervisionEvent
    where
        F: Fn(&SupervisionEvent) -> bool,
    {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
        while tokio::time::Instant::now() < deadline {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Ok(ev)) if pred(&ev) => return ev,
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                _ => break,
            }
        }
        panic!("timed out waiting for expected supervision event");
    }

    #[tokio::test]
    async fn supervisor_emits_adopted_events_stop_and_exited_and_persists_to_engine_event() {
        let state_dir = scratch_state_dir("lifecycle");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796718000:123456");
        probe.set_alive(4100, IdentityProvider::DarwinLibproc, &started);

        let machine = MachineContext {
            machine_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            hosts: vec!["workstation.local".to_string()],
            current_pid: std::process::id(),
        };
        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine,
            safety_liveness_interval: Duration::from_millis(200),
        };
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, Some(db.clone()), metrics.clone(), probe.clone())
                .expect("spawn supervisor");
        let mut rx = handle.subscribe();

        // Create run-101 pointer + spec AFTER supervisor starts -> kqueue/inotify discovers it!
        let (host_dir, digest) = setup_host_fixture(&state_dir, 101, 4100, &started, 1);
        let adopted = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.adopted" && e.run_id == Some(101)
        })
        .await;
        assert!(adopted.seq.is_some());

        // Append seq 1 and seq 2 to events.jsonl -> supervisor emits run_host.event idempotently.
        let events_path = run_host_events_path(&host_dir);
        let ev1 = r#"{"v":1,"seq":1,"at":"2026-12-08T00:00:01.000Z","kind":"agent-spawned","pid":4101,"group":true}"#;
        let ev2 = r#"{"v":1,"seq":2,"at":"2026-12-08T00:00:02.000Z","kind":"session","sessionId":"sess-101"}"#;
        write_atomic_private_bytes(&events_path, format!("{ev1}\n{ev2}\n").as_bytes())
            .expect("write events");

        let e1 = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.event" && e.payload["seq"] == 1
        })
        .await;
        assert_eq!(e1.payload["eventKind"], "agent-spawned");
        let e2 = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.event" && e.payload["seq"] == 2
        })
        .await;
        assert_eq!(e2.payload["eventKind"], "session");

        // Request safe-point stop -> writes atomic stop.json + emits run_host.stop_requested.
        handle
            .request_stop(101, "operator stop test", StopMode::SafePoint)
            .await
            .expect("request stop");
        assert!(run_host_stop_path(&host_dir).exists());
        let stop_ev = next_event_matching(&mut rx, |e| e.kind == "run_host.stop_requested").await;
        assert_eq!(stop_ev.payload["reason"], "operator stop test");

        // Append seq 3 and atomically write exit.json -> supervisor drains seq 3 then emits run_host.exited!
        {
            let mut f = std::fs::OpenOptions::new()
                .append(true)
                .open(&events_path)
                .expect("open events");
            writeln!(
                f,
                r#"{{"v":1,"seq":3,"at":"2026-12-08T00:00:03.000Z","kind":"exited","code":0,"timedOut":false,"notFound":false,"stopped":true,"stoppedByPlane":false}}"#
            )
            .expect("append seq 3");
        }
        let exit_json = json!({
            "v": 1,
            "runId": 101,
            "hostPid": 4100,
            "hostStarted": started,
            "specDigest": digest,
            "code": 0,
            "timedOut": false,
            "notFound": false,
            "stopped": true,
            "stoppedByPlane": false,
            "stdout": "done\n",
            "stderr": "",
            "sessionId": "sess-101",
            "lastSeq": 3,
            "egressCounts": null,
            "finishedAt": "2026-12-08T00:00:03.000Z",
            "error": null,
        });
        write_atomic_private_bytes(
            &crate::runhost_watch::run_host_exit_path(&host_dir),
            &serde_json::to_vec_pretty(&exit_json).unwrap(),
        )
        .expect("write exit.json");

        let exited = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.exited" && e.run_id == Some(101)
        })
        .await;
        assert_eq!(exited.payload["lastSeq"], 3);
        assert_eq!(exited.payload["exit"]["code"], 0);
        assert_eq!(exited.payload["exit"]["stopped"], true);

        // Verify events were durably persisted into `engine_event`!
        let persisted_count: i64 = db
            .read(Duration::from_secs(2), false, |conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM engine_event WHERE run_id = 101",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await
            .expect("query engine_event");
        assert!(
            persisted_count >= 5,
            "expected >= 5 persisted engine_event rows, got {persisted_count}"
        );
        assert!(metrics.snapshot().run_host_event_lag_ms.count >= 1);

        handle.shutdown();
        let _ = task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_detects_pid_reuse_start_time_mismatch_as_crash_not_alive() {
        let state_dir = scratch_state_dir("pid-reuse");
        let metrics = Arc::new(EngineMetrics::new());
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let old_started = format!("darwin:{BOOT_A}:1796718000:111111");
        let new_started = format!("darwin:{BOOT_A}:1796718000:222222");
        probe.set_alive(4200, IdentityProvider::DarwinLibproc, &old_started);
        let _ = setup_host_fixture(&state_dir, 202, 4200, &old_started, 1);

        let machine = MachineContext {
            machine_id: Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string()),
            hosts: vec!["workstation.local".to_string()],
            current_pid: std::process::id(),
        };
        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine,
            safety_liveness_interval: Duration::from_millis(100),
        };
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, None, metrics, probe.clone()).expect("spawn");
        let mut rx = handle.subscribe();

        // Wait until adopted, then simulate PID 4200 being reused by a newer process with different start usec!
        let runs = handle.rescan().await.expect("rescan");
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, SupervisedStatus::Alive);

        probe.set_alive(4200, IdentityProvider::DarwinLibproc, &new_started);
        let crashed = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.crashed" && e.run_id == Some(202)
        })
        .await;
        assert!(
            crashed.payload["reason"]
                .as_str()
                .unwrap_or("")
                .contains("reused PID"),
            "expected PID-reuse crash reason, got: {}",
            crashed.payload
        );

        handle.shutdown();
        let _ = task.await;
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_detects_real_process_crash_and_enforces_handoff_and_role_routes() {
        let state_dir = scratch_state_dir("real-crash");
        let metrics = Arc::new(EngineMetrics::new());
        let probe = Arc::new(NativeProcessProbe);

        // Spawn a real child process to act as the run host, record its exact native start identity.
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn child");
        let cpid = child.id();
        let started = probe.identity(cpid, None).expect("child identity");
        let _ = setup_host_fixture(&state_dir, 303, cpid, &started, 1);

        let machine = MachineContext {
            machine_id: None,
            hosts: vec!["localhost".to_string()],
            current_pid: std::process::id(),
        };
        let cfg = SupervisorConfig {
            state_dir: state_dir.clone(),
            machine,
            safety_liveness_interval: Duration::from_millis(150),
        };
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, None, metrics, probe.clone()).expect("spawn");
        let mut rx = handle.subscribe();

        // Console can read runs, but CANNOT invoke executor-only stop/handoff routes!
        let console_list = handle_supervision_route(
            Role::Console,
            "GET",
            "/v1/supervise/runs",
            json!(null),
            &handle,
        )
        .await
        .expect("console GET allowed");
        assert_eq!(console_list.0, 200);
        assert!(handle_supervision_route(
            Role::Console,
            "POST",
            "/v1/supervise/runs/303/stop",
            json!({"reason":"forbidden"}),
            &handle,
        )
        .await
        .is_none());

        // Proof-of-absence fails closed while host 303 is alive even with provider_started_at = None!
        let proof = handle
            .prove_absence(RunAbsenceInput {
                run_id: 303,
                mode: RunAbsenceMode::RecoveryBeforeRedispatch,
                run_record_present: true,
                provider_started_at: None,
                witnesses: Some(vec![]),
                owned_subprocess_count: Some(0),
                worktree: WorktreeAbsenceInput::NoWorktree,
                host_record: HostAbsenceState::Unchecked,
                expect_host_record: true,
                grace_elapsed: true,
                run_finished_at: None,
            })
            .await
            .expect("prove absence");
        assert!(!proof.is_proven_absent());

        // Kill the real child without writing exit.json -> supervisor emits run_host.crashed!
        let _ = child.kill();
        let _ = child.wait();
        let crashed = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.crashed" && e.run_id == Some(303)
        })
        .await;
        assert_eq!(crashed.payload["pid"], cpid);

        handle.shutdown();
        let _ = task.await;
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_handoff_leaves_live_host_running_without_stop_file() {
        let state_dir = scratch_state_dir("handoff");
        let metrics = Arc::new(EngineMetrics::new());
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796718000:555555");
        probe.set_alive(4300, IdentityProvider::DarwinLibproc, &started);
        let (host_dir, _) = setup_host_fixture(&state_dir, 404, 4300, &started, 1);

        let cfg = SupervisorConfig::new(
            state_dir.clone(),
            MachineContext {
                machine_id: None,
                hosts: vec!["localhost".to_string()],
                current_pid: std::process::id(),
            },
        );
        let (handle, task) = RunHostSupervisor::spawn(cfg, None, metrics, probe).expect("spawn");
        let mut rx = handle.subscribe();
        let runs = handle.rescan().await.expect("rescan");
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].status, SupervisedStatus::Alive);

        let handed = handle.handoff().await.expect("handoff");
        assert_eq!(handed, vec![404]);
        let ev = next_event_matching(&mut rx, |e| e.kind == "run_host.handed_off").await;
        assert_eq!(ev.run_id, Some(404));
        assert!(!run_host_stop_path(&host_dir).exists());

        handle.shutdown();
        let _ = task.await;
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_watches_runner_processes_and_reports_unsupported_and_untrusted() {
        let state_dir = scratch_state_dir("extra-cases");
        let rp_dir = state_dir.join(RUNNER_PROCESS_DIR);
        std::fs::create_dir(&rp_dir).expect("mkdir runner-processes");
        std::fs::set_permissions(&rp_dir, std::fs::Permissions::from_mode(0o700))
            .expect("chmod 700");

        let metrics = Arc::new(EngineMetrics::new());
        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let cfg = SupervisorConfig::new(
            state_dir.clone(),
            MachineContext {
                machine_id: None,
                hosts: vec!["here".to_string()],
                current_pid: std::process::id(),
            },
        );
        let (handle, task) =
            RunHostSupervisor::spawn(cfg, None, metrics, probe.clone()).expect("spawn");
        let mut rx = handle.subscribe();

        // 1. Unsupported protocol version -> run_host.unsupported_version.
        let _ = setup_host_fixture(&state_dir, 505, 4505, "2026-12-08T00:00:00.000Z", 99);
        let unsup = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.unsupported_version" && e.run_id == Some(505)
        })
        .await;
        assert!(unsup.payload["message"]
            .as_str()
            .unwrap_or("")
            .contains("Unsupported"));

        // 2. World-readable run-506.json -> run_host.untrusted_storage.
        let bad_ptr = run_host_pointer_path(&state_dir, 506);
        std::fs::write(&bad_ptr, "{}").expect("write bad ptr");
        std::fs::set_permissions(&bad_ptr, std::fs::Permissions::from_mode(0o644))
            .expect("chmod 644");
        let untrusted = next_event_matching(&mut rx, |e| {
            e.kind == "run_host.untrusted_storage" && e.run_id == Some(506)
        })
        .await;
        assert!(untrusted.payload["reason"]
            .as_str()
            .unwrap_or("")
            .contains("0600"));

        // 3. Writing a signed runner-processes/<sha>.json triggers runner_process.changed via kqueue/inotify!
        let holder = RunnerHolder {
            name: "w-sup".to_string(),
            host: "here".to_string(),
            registered_at: "2026-10-29T12:00:00.000Z".to_string(),
            credential_hash: "c".repeat(64),
        };
        let rec = crate::runhost_watch::seal_runner_process_record(
            &crate::runhost_watch::RunnerProcessRecord {
                v: 1,
                runner: holder.name.clone(),
                host: holder.host.clone(),
                registered_at: holder.registered_at.clone(),
                credential: crate::runhost_watch::credential_digest(&holder.credential_hash),
                processes: vec![crate::runhost_watch::RunnerProcessEntry {
                    pid: 4510,
                    role: crate::runhost_watch::RunnerProcessRole::Up,
                    started: "2026-10-29T11:59:59.000Z".to_string(),
                }],
                signature: None,
            },
            &holder.credential_hash,
        );
        let db_file = state_dir.join("orders.db");
        std::fs::write(&db_file, "").expect("touch db");
        let rp_file = runner_process_file(&db_file, &holder.name).expect("rp file");
        write_atomic_private_bytes(&rp_file, &serde_json::to_vec(&rec).unwrap()).expect("write rp");

        let rp_ev = next_event_matching(&mut rx, |e| e.kind == "runner_process.changed").await;
        assert_eq!(rp_ev.payload["valid"], true);
        assert_eq!(rp_ev.payload["runner"], "w-sup");

        // Verify prove_holder_gone over handle returns Gone when pid 4510 is absent.
        let proof = handle
            .prove_holder_gone(db_file, holder, "here".to_string())
            .await
            .expect("prove holder gone");
        assert!(proof.is_gone());

        handle.shutdown();
        let _ = task.await;
        let _ = std::fs::remove_dir_all(&state_dir);
    }

    #[tokio::test]
    async fn supervisor_streams_role_events_and_serves_routes_over_ipc_socketpair() {
        use crate::ipc::{make_engine_state, serve_role_stream, RoleRouter};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        use tokio::net::UnixStream;
        use zeroize::Zeroizing;

        let state_dir = scratch_state_dir("ipc-e2e");
        let metrics = Arc::new(EngineMetrics::new());
        let db = open_test_db(&state_dir, metrics.clone()).await;
        let state = make_engine_state(db.clone(), metrics.clone(), 205).expect("engine state");

        let probe = Arc::new(FakeProbe::new(Some(BOOT_A)));
        let started = format!("darwin:{BOOT_A}:1796718900:0");
        probe.set_alive(4600, IdentityProvider::DarwinLibproc, &started);

        let cfg = SupervisorConfig::new(
            state_dir.clone(),
            MachineContext {
                machine_id: None,
                hosts: vec!["here".to_string()],
                current_pid: std::process::id(),
            },
        );
        let (sup_handle, sup_task) =
            RunHostSupervisor::spawn(cfg, Some(db.clone()), metrics, probe).expect("spawn sup");
        let role_events_rx = sup_handle.subscribe_role_events();

        let sup_for_router = sup_handle.clone();
        let router: RoleRouter = Arc::new(move |role, method, path, body| {
            let h = sup_for_router.clone();
            Box::pin(async move { handle_supervision_route(role, &method, &path, body, &h).await })
        });

        let (server_stream, client_stream) = UnixStream::pair().expect("socketpair");
        let (stop_tx, stop_rx) = watch::channel(false);
        let token = Zeroizing::new("1:suptoken".to_string());
        let ipc_task = tokio::spawn(serve_role_stream(
            Role::Executor,
            server_stream,
            token,
            state,
            Some(router),
            Some(role_events_rx),
            stop_rx,
        ));

        let (r, mut w) = tokio::io::split(client_stream);
        let mut lines = BufReader::new(r).lines();

        // Create a live host -> pushed automatically over the socketpair as a RoleEvent!
        let _ = setup_host_fixture(&state_dir, 606, 4600, &started, 1);
        let pushed_line = tokio::time::timeout(Duration::from_secs(3), lines.next_line())
            .await
            .expect("push timeout")
            .expect("io")
            .expect("eof");
        let pushed: Value = serde_json::from_str(&pushed_line).expect("json");
        assert_eq!(pushed["event"], "run_host.adopted");
        assert_eq!(pushed["payload"]["runId"], 606);
        assert!(pushed["payload"]["engineEventSeq"].as_i64().is_some());

        // Query GET /v1/supervise/runs over the same socketpair!
        w.write_all(
            b"{\"id\":1,\"token\":\"1:suptoken\",\"method\":\"GET\",\"path\":\"/v1/supervise/runs\"}\n",
        )
        .await
        .expect("write req");
        let resp_line = tokio::time::timeout(Duration::from_secs(3), lines.next_line())
            .await
            .expect("resp timeout")
            .expect("io")
            .expect("eof");
        let resp: Value = serde_json::from_str(&resp_line).expect("json");
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["status"], 200);
        assert_eq!(resp["body"]["runs"][0]["runId"], 606);
        assert_eq!(resp["body"]["runs"][0]["status"], "alive");

        let _ = stop_tx.send(true);
        sup_handle.shutdown();
        drop(w);
        drop(lines);
        let _ = ipc_task.await;
        let _ = sup_task.await;
        db.shutdown();
        let _ = std::fs::remove_dir_all(&state_dir);
    }
}
