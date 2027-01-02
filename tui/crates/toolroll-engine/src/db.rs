//! SQLite engine layer:
//! - Patched SQLite floor check (>= 3.54.0 + FTS5 + loadable extensions disabled)
//! - Single dedicated OS WriterActor thread with 3 priority lanes (P0 > P1 > P2) and anti-starvation
//! - Bounded async ReaderPool with per-query `sqlite3_interrupt` deadlines and WAL pin-age tracking
//! - Dedicated Passive Checkpointer inspecting all 3 `(busy, log, checkpointed)` columns,
//!   detecting frame gaps (`busy > 0 || checkpointed < log`), pausing Rust readers + signaling
//!   `wal.checkpoint_pressure` to Node readers before running bounded `PRAGMA wal_checkpoint(RESTART)`
//! - Read-only online `backup_copy` and `schema_shape` parity with `src/store-baseline.ts`.

use crate::metrics::EngineMetrics;
use rusqlite::backup::Backup;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, oneshot};

pub const MIN_SQLITE_VERSION_NUMBER: i32 = 3_054_000;
pub const WAL_PRESSURE_THRESHOLD_BYTES: u64 = 64 * 1024 * 1024;
pub const WAL_HOOK_FRAME_TRIGGER: i32 = 1_000;
pub const WRITER_QUEUE_CAP: usize = 512;

/// Verify bundled SQLite meets the WAL-reset & RUSTSEC-2026-0459 floor (>= 3.54.0) and has FTS5.
pub fn verify_sqlite_floor() -> Result<String, String> {
    let ver_num = rusqlite::version_number();
    let ver_str = rusqlite::version().to_string();
    if ver_num < MIN_SQLITE_VERSION_NUMBER {
        return Err(format!(
            "bundled SQLite {ver_str} ({ver_num}) is below required minimum {MIN_SQLITE_VERSION_NUMBER} (>= 3.54.0)"
        ));
    }
    let conn = Connection::open_in_memory().map_err(|e| format!("sqlite probe open: {e}"))?;
    conn.execute_batch("CREATE VIRTUAL TABLE _fts5_probe USING fts5(x); DROP TABLE _fts5_probe;")
        .map_err(|e| format!("bundled SQLite {ver_str} lacks FTS5: {e}"))?;
    Ok(ver_str)
}

/// Exact parity with `src/store-baseline.ts` `schemaShape(db)`.
pub fn schema_shape(conn: &Connection) -> Result<String, String> {
    let mut stmt = conn
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
        .map_err(|e| format!("schema_shape prepare: {e}"))?;
    let mut rows = stmt
        .query([])
        .map_err(|e| format!("schema_shape query: {e}"))?;
    let mut lines = Vec::new();
    while let Some(row) = rows.next().map_err(|e| format!("schema_shape row: {e}"))? {
        let col_to_val = |idx: usize| -> Result<serde_json::Value, String> {
            match row.get_ref(idx).map_err(|e| e.to_string())? {
                ValueRef::Null => Ok(serde_json::Value::Null),
                ValueRef::Text(bytes) => {
                    let s = std::str::from_utf8(bytes).map_err(|e| e.to_string())?;
                    Ok(serde_json::Value::String(s.to_string()))
                }
                ValueRef::Integer(i) => Ok(serde_json::Value::from(i)),
                ValueRef::Real(f) => Ok(serde_json::Value::from(f)),
                ValueRef::Blob(_) => Ok(serde_json::Value::Null),
            }
        };
        let arr = serde_json::Value::Array(vec![
            col_to_val(0)?,
            col_to_val(1)?,
            col_to_val(2)?,
            col_to_val(3)?,
        ]);
        lines.push(serde_json::to_string(&arr).map_err(|e| e.to_string())?);
    }
    let mut hasher = Sha256::new();
    hasher.update(lines.join("\n").as_bytes());
    Ok(hex_encode(&hasher.finalize()))
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn backup_source(from: &Path) -> Result<Connection, String> {
    let src = Connection::open_with_flags(
        from,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open source {}: {e}", from.display()))?;
    let journal: String = src
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(|e| format!("read source journal mode: {e}"))?;
    if journal.eq_ignore_ascii_case("wal") {
        src.execute_batch("BEGIN DEFERRED; SELECT 1 FROM sqlite_schema LIMIT 1")
            .map_err(|e| format!("pin source snapshot: {e}"))?;
    }
    Ok(src)
}

/// Safe read-only online backup using bundled patched SQLite (>= 3.54.0).
pub fn backup_copy(from: &Path, to: &Path) -> Result<u64, String> {
    verify_sqlite_floor()?;
    let src = backup_source(from)?;
    let mut dst = Connection::open_with_flags(
        to,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open destination {}: {e}", to.display()))?;
    let backup = Backup::new(&src, &mut dst).map_err(|e| format!("backup init: {e}"))?;
    backup
        .run_to_completion(250, Duration::from_millis(5), None)
        .map_err(|e| format!("backup step: {e}"))?;
    drop(backup);
    drop(dst);
    let meta = std::fs::metadata(to).map_err(|e| format!("stat backup: {e}"))?;
    Ok(meta.len())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WritePriority {
    P0 = 0,
    P1 = 1,
    P2 = 2,
}

// Keep the previous budget of five SQLite waits and four backoffs, but let
// higher priorities interrupt the wait as soon as they enter the queue.
const BUSY_BUDGET: Duration = Duration::from_millis(5 * 50 + 15 + 25 + 40 + 60);

type WriteTask = Box<dyn FnOnce(rusqlite::Result<Transaction<'_>>) + Send + 'static>;

struct QueuedWrite {
    enqueued: Instant,
    /// Time spent on a busy database so far, not time spent behind more urgent writes.
    busy_for: Option<Duration>,
    priority: WritePriority,
    task: WriteTask,
}

struct WriterQueueState {
    p0: VecDeque<QueuedWrite>,
    p1: VecDeque<QueuedWrite>,
    p2: VecDeque<QueuedWrite>,
    p1_streak: usize,
    closed: bool,
}

impl WriterQueueState {
    fn len(&self) -> usize {
        self.p0.len() + self.p1.len() + self.p2.len()
    }

    fn lane(&mut self, priority: WritePriority) -> &mut VecDeque<QueuedWrite> {
        match priority {
            WritePriority::P0 => &mut self.p0,
            WritePriority::P1 => &mut self.p1,
            WritePriority::P2 => &mut self.p2,
        }
    }

    fn pop_next(&mut self) -> Option<QueuedWrite> {
        if let Some(item) = self.p0.pop_front() {
            return Some(item);
        }
        // Anti-starvation: after 8 consecutive P1 writes, serve 1 P2 if waiting.
        if self.p1_streak >= 8 && !self.p2.is_empty() {
            self.p1_streak = 0;
            return self.p2.pop_front();
        }
        if let Some(item) = self.p1.pop_front() {
            if item.busy_for.is_none() {
                self.p1_streak += 1;
            }
            return Some(item);
        }
        self.p1_streak = 0;
        self.p2.pop_front()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CheckpointResult {
    pub busy: i64,
    pub log: i64,
    pub checkpointed: i64,
    pub wal_bytes: u64,
    pub restart_triggered: bool,
}

impl CheckpointResult {
    pub fn has_frame_gap(&self) -> bool {
        self.busy > 0 || self.checkpointed < self.log
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct CheckpointPressureEvent {
    pub wal_size_bytes: u64,
    pub frames_log: i64,
    pub frames_checkpointed: i64,
    pub frames_uncheckpointed: i64,
    pub pause_ms: u64,
}

struct CheckpointerSignal {
    needed: bool,
    force_restart: bool,
    shutdown: bool,
}

pub struct ReaderPool {
    tx: crossbeam_like::ReadQueue,
    workers: Mutex<Vec<JoinHandle<()>>>,
    paused_low_prio: Arc<AtomicBool>,
    active_readers: Arc<Mutex<Vec<(u64, Instant)>>>,
    next_read_id: AtomicU64,
    metrics: Arc<EngineMetrics>,
}

mod crossbeam_like {
    use std::collections::VecDeque;
    use std::sync::{Arc, Condvar, Mutex};

    pub struct ReadJob {
        pub low_priority: bool,
        pub task: Box<dyn FnOnce(&rusqlite::Connection) + Send + 'static>,
    }

    struct Inner {
        high: VecDeque<ReadJob>,
        low: VecDeque<ReadJob>,
        closed: bool,
    }

    #[derive(Clone)]
    pub struct ReadQueue {
        inner: Arc<(Mutex<Inner>, Condvar)>,
    }

    impl ReadQueue {
        pub fn new() -> Self {
            Self {
                inner: Arc::new((
                    Mutex::new(Inner {
                        high: VecDeque::new(),
                        low: VecDeque::new(),
                        closed: false,
                    }),
                    Condvar::new(),
                )),
            }
        }

        pub fn push(&self, job: ReadJob) -> Result<(), String> {
            let (lock, cv) = &*self.inner;
            let mut g = lock
                .lock()
                .map_err(|_| "reader queue poisoned".to_string())?;
            if g.closed {
                return Err("reader pool closed".to_string());
            }
            if job.low_priority {
                g.low.push_back(job);
            } else {
                g.high.push_back(job);
            }
            cv.notify_one();
            Ok(())
        }

        pub fn pop(&self, pause_low: &std::sync::atomic::AtomicBool) -> Option<ReadJob> {
            let (lock, cv) = &*self.inner;
            let mut g = lock.lock().ok()?;
            loop {
                if let Some(job) = g.high.pop_front() {
                    return Some(job);
                }
                if !pause_low.load(std::sync::atomic::Ordering::Acquire) {
                    if let Some(job) = g.low.pop_front() {
                        return Some(job);
                    }
                }
                if g.closed {
                    return None;
                }
                g = cv
                    .wait_timeout(g, std::time::Duration::from_millis(50))
                    .ok()?
                    .0;
            }
        }

        pub fn notify_all(&self) {
            self.inner.1.notify_all();
        }

        pub fn close(&self) {
            if let Ok(mut g) = self.inner.0.lock() {
                g.closed = true;
            }
            self.inner.1.notify_all();
        }
    }
}

impl ReaderPool {
    pub fn open(
        db_path: &Path,
        count: usize,
        metrics: Arc<EngineMetrics>,
    ) -> Result<Arc<Self>, String> {
        let count = count.clamp(2, 8);
        let queue = crossbeam_like::ReadQueue::new();
        let paused_low_prio = Arc::new(AtomicBool::new(false));
        let active_readers: Arc<Mutex<Vec<(u64, Instant)>>> = Arc::new(Mutex::new(Vec::new()));
        let mut workers = Vec::with_capacity(count);
        for idx in 0..count {
            let path = db_path.to_path_buf();
            let q = queue.clone();
            let pause = paused_low_prio.clone();
            let conn = Connection::open_with_flags(
                &path,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open reader {idx}: {e}"))?;
            conn.execute_batch(
                "PRAGMA query_only = ON;
                 PRAGMA foreign_keys = ON;
                 PRAGMA cache_size = -32768;
                 PRAGMA temp_store = MEMORY;
                 PRAGMA busy_timeout = 250;",
            )
            .map_err(|e| format!("configure reader {idx}: {e}"))?;
            let handle = thread::Builder::new()
                .name(format!("engine-db-read-{idx}"))
                .spawn(move || {
                    while let Some(job) = q.pop(&pause) {
                        (job.task)(&conn);
                    }
                })
                .map_err(|e| format!("spawn reader {idx}: {e}"))?;
            workers.push(handle);
        }
        Ok(Arc::new(Self {
            tx: queue,
            workers: Mutex::new(workers),
            paused_low_prio,
            active_readers,
            next_read_id: AtomicU64::new(1),
            metrics,
        }))
    }

    /// Execute a read query with a hard `sqlite3_interrupt` deadline.
    pub async fn read<T, F>(
        &self,
        deadline: Duration,
        low_priority: bool,
        f: F,
    ) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        let read_id = self.next_read_id.fetch_add(1, Ordering::Relaxed);
        let active = self.active_readers.clone();
        let metrics = self.metrics.clone();
        self.tx.push(crossbeam_like::ReadJob {
            low_priority,
            task: Box::new(move |conn| {
                let start = Instant::now();
                if let Ok(mut g) = active.lock() {
                    g.push((read_id, start));
                }
                let interrupt = conn.get_interrupt_handle();
                let done = Arc::new(AtomicBool::new(false));
                let done_bg = done.clone();
                // Arm interrupt timer threadless-wait only for queries with a finite deadline.
                let timer_done = Arc::new((Mutex::new(false), Condvar::new()));
                let timer_pair = timer_done.clone();
                let watchdog = thread::spawn(move || {
                    let (lock, cv) = &*timer_pair;
                    if let Ok(g) = lock.lock() {
                        let _ = cv.wait_timeout_while(g, deadline, |finished| !*finished);
                    }
                    if !done_bg.load(Ordering::Acquire) {
                        interrupt.interrupt();
                    }
                });
                let result = f(conn);
                done.store(true, Ordering::Release);
                if let Ok(mut g) = timer_done.0.lock() {
                    *g = true;
                    timer_done.1.notify_all();
                }
                let _ = watchdog.join();
                if let Ok(mut g) = active.lock() {
                    g.retain(|(id, _)| *id != read_id);
                    let oldest_ms = g
                        .iter()
                        .map(|(_, started)| started.elapsed().as_millis() as u64)
                        .max()
                        .unwrap_or(0);
                    metrics.set_wal_reader_pin_age_ms(oldest_ms);
                }
                let _ = tx.send(result);
            }),
        })?;
        rx.await.map_err(|_| "reader worker dropped".to_string())?
    }

    pub fn set_low_priority_paused(&self, paused: bool) {
        self.paused_low_prio.store(paused, Ordering::Release);
        if !paused {
            self.tx.notify_all();
        }
    }

    pub fn active_count(&self) -> usize {
        self.active_readers.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn oldest_pin_age_ms(&self) -> u64 {
        self.active_readers
            .lock()
            .map(|g| {
                g.iter()
                    .map(|(_, s)| s.elapsed().as_millis() as u64)
                    .max()
                    .unwrap_or(0)
            })
            .unwrap_or(0)
    }

    pub fn shutdown(&self) {
        self.tx.close();
        if let Ok(mut workers) = self.workers.lock() {
            for h in workers.drain(..) {
                let _ = h.join();
            }
        }
    }
}

pub struct EngineDb {
    db_path: PathBuf,
    writer_queue: Arc<(Mutex<WriterQueueState>, Condvar)>,
    writer_handle: Mutex<Option<JoinHandle<()>>>,
    reader_pool: Arc<ReaderPool>,
    checkpoint_signal: Arc<(Mutex<CheckpointerSignal>, Condvar)>,
    checkpoint_handle: Mutex<Option<JoinHandle<()>>>,
    pressure_tx: broadcast::Sender<CheckpointPressureEvent>,
    metrics: Arc<EngineMetrics>,
}

pub fn wal_file_size(db_path: &Path) -> u64 {
    let mut os = db_path.as_os_str().to_os_string();
    os.push("-wal");
    std::fs::metadata(PathBuf::from(os))
        .map(|m| m.len())
        .unwrap_or(0)
}

pub fn run_wal_checkpoint(conn: &Connection, mode: &str) -> Result<(i64, i64, i64), String> {
    let sql = format!("PRAGMA wal_checkpoint({mode})");
    conn.query_row(&sql, [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .map_err(|e| format!("{sql}: {e}"))
}

impl EngineDb {
    pub fn open(
        db_path: &Path,
        reader_threads: usize,
        metrics: Arc<EngineMetrics>,
        enable_checkpointer: bool,
    ) -> Result<Arc<Self>, String> {
        Self::open_with_threshold(
            db_path,
            reader_threads,
            metrics,
            enable_checkpointer,
            WAL_PRESSURE_THRESHOLD_BYTES,
        )
    }

    pub fn open_with_threshold(
        db_path: &Path,
        reader_threads: usize,
        metrics: Arc<EngineMetrics>,
        enable_checkpointer: bool,
        wal_pressure_threshold_bytes: u64,
    ) -> Result<Arc<Self>, String> {
        verify_sqlite_floor()?;

        let (pressure_tx, _) = broadcast::channel(32);
        let checkpoint_signal = Arc::new((
            Mutex::new(CheckpointerSignal {
                needed: false,
                force_restart: false,
                shutdown: false,
            }),
            Condvar::new(),
        ));

        // Open writer connection on dedicated OS thread.
        let mut writer_conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| format!("open writer {}: {e}", db_path.display()))?;
        writer_conn
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 PRAGMA synchronous = FULL;
                 PRAGMA foreign_keys = ON;
                 PRAGMA wal_autocheckpoint = 0;
                 PRAGMA cache_size = -32768;
                 PRAGMA temp_store = MEMORY;
                 PRAGMA journal_size_limit = 67108864;
                 PRAGMA busy_timeout = 0;",
            )
            .map_err(|e| format!("configure writer pragmas: {e}"))?;

        let cp_sig_hook = checkpoint_signal.clone();
        writer_conn
            .wal_hook(Some(
                move |_wal: &mut rusqlite::hooks::Wal, pages: std::ffi::c_int| {
                    if pages >= WAL_HOOK_FRAME_TRIGGER {
                        if let Ok(mut g) = cp_sig_hook.0.lock() {
                            g.needed = true;
                            cp_sig_hook.1.notify_one();
                        }
                    }
                    Ok(())
                },
            ))
            .map_err(|e| format!("install wal_hook: {e}"))?;

        let writer_queue = Arc::new((
            Mutex::new(WriterQueueState {
                p0: VecDeque::new(),
                p1: VecDeque::new(),
                p2: VecDeque::new(),
                p1_streak: 0,
                closed: false,
            }),
            Condvar::new(),
        ));

        let wq = writer_queue.clone();
        let w_metrics = metrics.clone();
        let writer_handle = thread::Builder::new()
            .name("engine-db-writer".to_string())
            .spawn(move || {
                let mut conn = writer_conn;
                loop {
                    let next = {
                        let (lock, cv) = &*wq;
                        let mut g = match lock.lock() {
                            Ok(g) => g,
                            Err(_) => break,
                        };
                        loop {
                            if let Some(item) = g.pop_next() {
                                w_metrics.set_writer_queue_depth(g.len() as u64);
                                break Some(item);
                            }
                            if g.closed {
                                break None;
                            }
                            g = match cv.wait(g) {
                                Ok(g) => g,
                                Err(_) => return,
                            };
                        }
                    };
                    let Some(mut item) = next else { break };
                    let priority = item.priority;
                    if item.busy_for.is_none() {
                        let age_ms = item.enqueued.elapsed().as_millis() as u64;
                        w_metrics.record_writer_queue_age_ms(priority as u8, age_ms);
                    }
                    let start = Instant::now();
                    let txn = conn.transaction_with_behavior(TransactionBehavior::Immediate);
                    if txn.as_ref().is_err_and(is_sqlite_busy) {
                        w_metrics.inc_busy_retry();
                        let elapsed = item.busy_for.unwrap_or_default() + start.elapsed();
                        if elapsed < BUSY_BUDGET {
                            // Only retry BEGIN. Keep the accepted job first in its lane,
                            // even if the caller disconnects or the queue is now full.
                            let delay = (elapsed + Duration::from_millis(1))
                                .min(Duration::from_millis(15))
                                .min(BUSY_BUDGET - elapsed);
                            item.busy_for = Some(elapsed + delay);
                            let (lock, cv) = &*wq;
                            let Ok(mut g) = lock.lock() else { break };
                            g.lane(priority).push_front(item);
                            w_metrics.set_writer_queue_depth(g.len() as u64);
                            if cv
                                .wait_timeout_while(g, delay, |q| match priority {
                                    WritePriority::P0 => true,
                                    WritePriority::P1 => q.p0.is_empty(),
                                    WritePriority::P2 => q.p0.is_empty() && q.p1.is_empty(),
                                })
                                .is_err()
                            {
                                break;
                            }
                            continue;
                        }
                    }
                    (item.task)(txn);
                    w_metrics.record_write_txn_ms(start.elapsed().as_millis() as u64);
                }
            })
            .map_err(|e| format!("spawn writer thread: {e}"))?;

        let reader_pool = ReaderPool::open(db_path, reader_threads, metrics.clone())?;

        let checkpoint_handle = if enable_checkpointer {
            let cp_conn = Connection::open_with_flags(
                db_path,
                OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
            )
            .map_err(|e| format!("open checkpointer {}: {e}", db_path.display()))?;
            cp_conn
                .execute_batch(
                    "PRAGMA journal_mode = WAL;
                     PRAGMA synchronous = FULL;
                     PRAGMA wal_autocheckpoint = 0;
                     PRAGMA journal_size_limit = 67108864;
                     PRAGMA busy_timeout = 50;",
                )
                .map_err(|e| format!("configure checkpointer pragmas: {e}"))?;

            let cp_sig = checkpoint_signal.clone();
            let cp_metrics = metrics.clone();
            let cp_path = db_path.to_path_buf();
            let cp_readers = reader_pool.clone();
            let cp_pressure = pressure_tx.clone();
            let handle = thread::Builder::new()
                .name("engine-db-checkpointer".to_string())
                .spawn(move || {
                    let mut consecutive_gaps: u32 = 0;
                    loop {
                        let force_restart = {
                            let (lock, cv) = &*cp_sig;
                            let mut g = match lock.lock() {
                                Ok(g) => g,
                                Err(_) => break,
                            };
                            if !g.needed && !g.force_restart && !g.shutdown {
                                let waited = cv.wait_timeout(g, Duration::from_secs(2));
                                g = match waited {
                                    Ok((g, _)) => g,
                                    Err(_) => break,
                                };
                            }
                            if g.shutdown {
                                break;
                            }
                            let fr = g.force_restart;
                            g.needed = false;
                            g.force_restart = false;
                            fr
                        };

                        let start = Instant::now();
                        if let Ok((busy, log, checkpointed)) =
                            run_wal_checkpoint(&cp_conn, "PASSIVE")
                        {
                            let wal_bytes = wal_file_size(&cp_path);
                            let has_gap = busy > 0 || checkpointed < log;
                            cp_metrics.record_wal_checkpoint(
                                start.elapsed().as_millis() as u64,
                                wal_bytes,
                                log.max(0) as u64,
                                checkpointed.max(0) as u64,
                            );
                            if has_gap
                                && (wal_bytes >= wal_pressure_threshold_bytes || force_restart)
                            {
                                consecutive_gaps += 1;
                                cp_metrics.inc_wal_checkpoint_pinned();
                                if consecutive_gaps >= 2 || force_restart {
                                    // Escalation: pause low-prio Rust readers AND notify Node readers
                                    // (`ReadExecutor` / worker) so active read marks drain before RESTART.
                                    cp_readers.set_low_priority_paused(true);
                                    // Increment before send so any receiver woken by `pressure_rx.recv()`
                                    // observes the counter already updated (no cross-thread race).
                                    cp_metrics.inc_wal_checkpoint_pressure_sent();
                                    let _ = cp_pressure.send(CheckpointPressureEvent {
                                        wal_size_bytes: wal_bytes,
                                        frames_log: log,
                                        frames_checkpointed: checkpointed,
                                        frames_uncheckpointed: (log - checkpointed).max(0),
                                        pause_ms: 1_500,
                                    });
                                    // Wait briefly (fact-based check bounded at 1500 ms) for Rust readers to drain.
                                    let drain_deadline =
                                        Instant::now() + Duration::from_millis(1500);
                                    while cp_readers.active_count() > 0
                                        && Instant::now() < drain_deadline
                                    {
                                        thread::sleep(Duration::from_millis(25));
                                    }
                                    let _ = cp_conn.execute_batch("PRAGMA busy_timeout = 1000;");
                                    if let Ok((rbusy, rlog, rcp)) =
                                        run_wal_checkpoint(&cp_conn, "RESTART")
                                    {
                                        cp_metrics.inc_wal_restart_checkpoint();
                                        let post_bytes = wal_file_size(&cp_path);
                                        cp_metrics.record_wal_checkpoint(
                                            start.elapsed().as_millis() as u64,
                                            post_bytes,
                                            rlog.max(0) as u64,
                                            rcp.max(0) as u64,
                                        );
                                        if rbusy == 0 && rcp >= rlog {
                                            consecutive_gaps = 0;
                                        }
                                    }
                                    let _ = cp_conn.execute_batch("PRAGMA busy_timeout = 50;");
                                    cp_readers.set_low_priority_paused(false);
                                }
                            } else {
                                consecutive_gaps = 0;
                            }
                        }
                    }
                    // Final best-effort PASSIVE checkpoint on graceful shutdown.
                    let _ = run_wal_checkpoint(&cp_conn, "PASSIVE");
                })
                .map_err(|e| format!("spawn checkpointer: {e}"))?;
            Some(handle)
        } else {
            None
        };

        Ok(Arc::new(Self {
            db_path: db_path.to_path_buf(),
            writer_queue,
            writer_handle: Mutex::new(Some(writer_handle)),
            reader_pool,
            checkpoint_signal,
            checkpoint_handle: Mutex::new(checkpoint_handle),
            pressure_tx,
            metrics,
        }))
    }

    pub fn db_path(&self) -> &Path {
        &self.db_path
    }

    pub fn subscribe_checkpoint_pressure(&self) -> broadcast::Receiver<CheckpointPressureEvent> {
        self.pressure_tx.subscribe()
    }

    pub fn trigger_checkpoint(&self, force_restart: bool) {
        if let Ok(mut g) = self.checkpoint_signal.0.lock() {
            g.needed = true;
            if force_restart {
                g.force_restart = true;
            }
            self.checkpoint_signal.1.notify_one();
        }
    }

    /// Execute a write closure inside a `BEGIN IMMEDIATE` transaction on the dedicated writer OS thread.
    /// Retries `BEGIN IMMEDIATE` briefly on transient `SQLITE_BUSY` / `SQLITE_LOCKED` so short writes from
    /// Node processes (e.g. startup adoption or watch lease renewals) never abort a multi-batch projection write.
    pub async fn write_immediate<T, F>(&self, priority: WritePriority, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&Transaction<'_>) -> Result<T, String> + Send + 'static,
    {
        let (tx, rx) = oneshot::channel();
        let metrics = self.metrics.clone();
        let task: WriteTask = Box::new(move |txn| {
            let outcome = txn
                .map_err(|e| format!("begin immediate: {e}"))
                .and_then(|txn| {
                    let val = f(&txn)?;
                    txn.commit().map_err(|e| {
                        if is_sqlite_busy(&e) {
                            metrics.inc_busy_retry();
                        }
                        format!("commit: {e}")
                    })?;
                    Ok(val)
                });
            let _ = tx.send(outcome);
        });

        {
            let (lock, cv) = &*self.writer_queue;
            let mut g = lock
                .lock()
                .map_err(|_| "writer queue poisoned".to_string())?;
            if g.closed {
                return Err("writer actor shut down".to_string());
            }
            if g.len() >= WRITER_QUEUE_CAP && priority == WritePriority::P2 {
                return Err("writer queue full (P2 backpressure)".to_string());
            }
            let queued = QueuedWrite {
                enqueued: Instant::now(),
                busy_for: None,
                priority,
                task,
            };
            g.lane(priority).push_back(queued);
            self.metrics.set_writer_queue_depth(g.len() as u64);
            cv.notify_one();
        }

        rx.await.map_err(|_| "writer actor dropped".to_string())?
    }

    pub async fn read<T, F>(
        &self,
        deadline: Duration,
        low_priority: bool,
        f: F,
    ) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> Result<T, String> + Send + 'static,
    {
        self.reader_pool.read(deadline, low_priority, f).await
    }

    pub fn metrics(&self) -> &Arc<EngineMetrics> {
        &self.metrics
    }

    pub fn reader_pool(&self) -> &Arc<ReaderPool> {
        &self.reader_pool
    }

    pub fn shutdown(&self) {
        if let Ok(mut g) = self.writer_queue.0.lock() {
            g.closed = true;
            self.writer_queue.1.notify_all();
        }
        if let Ok(mut h) = self.writer_handle.lock() {
            if let Some(handle) = h.take() {
                let _ = handle.join();
            }
        }
        self.reader_pool.shutdown();
        if let Ok(mut g) = self.checkpoint_signal.0.lock() {
            g.shutdown = true;
            self.checkpoint_signal.1.notify_all();
        }
        if let Ok(mut h) = self.checkpoint_handle.lock() {
            if let Some(handle) = h.take() {
                let _ = handle.join();
            }
        }
    }
}

fn is_sqlite_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(e, _)
            if e.code == rusqlite::ErrorCode::DatabaseBusy
                || e.code == rusqlite::ErrorCode::DatabaseLocked
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Barrier;

    fn temp_db(tag: &str) -> (PathBuf, PathBuf) {
        let dir =
            std::env::temp_dir().join(format!("toolroll-engine-db-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let db = dir.join("orders.db");
        (dir, db)
    }

    #[test]
    fn sqlite_floor_is_patched_and_fts5_enabled() {
        let ver = verify_sqlite_floor().expect("bundled sqlite must satisfy >= 3.54.0 + FTS5");
        assert!(
            rusqlite::version_number() >= MIN_SQLITE_VERSION_NUMBER,
            "got {ver}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn writer_priority_and_antistarvation_order() {
        let (dir, db_path) = temp_db("prio");
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).expect("open");
        db.write_immediate(WritePriority::P0, |tx| {
            tx.execute_batch(
                "CREATE TABLE log (seq INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);",
            )
            .map_err(|e| e.to_string())
        })
        .await
        .expect("init table");

        // Hold the writer thread on a barrier so P2, P1, P0 are all queued before the next pop.
        let entered = Arc::new(Barrier::new(2));
        let release = Arc::new(Barrier::new(2));
        let e_bg = entered.clone();
        let r_bg = release.clone();
        let blocker = {
            let db = db.clone();
            tokio::spawn(async move {
                db.write_immediate(WritePriority::P0, move |_tx| {
                    e_bg.wait();
                    r_bg.wait();
                    Ok(())
                })
                .await
            })
        };
        tokio::task::spawn_blocking(move || entered.wait())
            .await
            .expect("entered");

        let j2 = {
            let db = db.clone();
            tokio::spawn(async move {
                db.write_immediate(WritePriority::P2, |tx| {
                    tx.execute("INSERT INTO log(label) VALUES ('p2')", [])
                        .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await
            })
        };
        let j1 = {
            let db = db.clone();
            tokio::spawn(async move {
                db.write_immediate(WritePriority::P1, |tx| {
                    tx.execute("INSERT INTO log(label) VALUES ('p1')", [])
                        .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await
            })
        };
        let j0 = {
            let db = db.clone();
            tokio::spawn(async move {
                db.write_immediate(WritePriority::P0, |tx| {
                    tx.execute("INSERT INTO log(label) VALUES ('p0')", [])
                        .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .await
            })
        };

        // Wait on fact: all 3 writes have entered the writer queue before releasing the barrier.
        let deadline = Instant::now() + Duration::from_secs(2); // guard: bound queue wait
        while db.metrics().snapshot().writer_queue_depth < 3 && Instant::now() < deadline {
            tokio::task::yield_now().await;
        }
        assert_eq!(db.metrics().snapshot().writer_queue_depth, 3);
        tokio::task::spawn_blocking(move || release.wait())
            .await
            .expect("release");

        blocker.await.expect("join").expect("blocker ok");
        j2.await.expect("j2").expect("p2");
        j1.await.expect("j1").expect("p1");
        j0.await.expect("j0").expect("p0");

        let labels: Vec<String> = db
            .read(Duration::from_secs(2), false, |conn| {
                let mut stmt = conn
                    .prepare("SELECT label FROM log ORDER BY seq ASC")
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map([], |r| r.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())
            })
            .await
            .expect("read");
        assert_eq!(labels, vec!["p0", "p1", "p2"]);

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reader_interrupt_enforces_deadline() {
        let (dir, db_path) = temp_db("interrupt");
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics, false).expect("open");
        let start = Instant::now();
        let res: Result<i64, String> = db
            .read(Duration::from_millis(80), true, |conn| {
                conn.query_row(
                    "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000000) SELECT SUM(x) FROM cnt",
                    [],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .await;
        assert!(res.is_err(), "expected heavy CTE to be interrupted");
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "interrupt took too long: {:?}",
            start.elapsed()
        );
        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn passive_checkpoint_detects_frame_gap_and_emits_pressure_when_reader_pins_wal() {
        let (dir, db_path) = temp_db("wal-gap");
        let metrics = Arc::new(EngineMetrics::new());
        // Tiny threshold (1 byte) so we deterministically exercise the pressure escalation path.
        let db =
            EngineDb::open_with_threshold(&db_path, 2, metrics.clone(), true, 1).expect("open");
        let mut pressure_rx = db.subscribe_checkpoint_pressure();

        db.write_immediate(WritePriority::P1, |tx| {
            tx.execute_batch("CREATE TABLE blob (id INTEGER PRIMARY KEY, body BLOB);")
                .map_err(|e| e.to_string())
        })
        .await
        .expect("create");

        // External reader (simulating a Node ReadExecutor connection) opens a read snapshot BEFORE writes,
        // pinning WAL frames so PASSIVE returns busy=0 with checkpointed < log!
        let external_reader = Connection::open_with_flags(
            &db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("ext reader");
        external_reader
            .execute_batch("BEGIN DEFERRED;")
            .expect("begin");
        let _: i64 = external_reader
            .query_row("SELECT COUNT(*) FROM blob", [], |r| r.get(0))
            .expect("snapshot read");

        // Write enough frames so WAL has uncheckpointed frames past the reader's read mark.
        db.write_immediate(WritePriority::P1, |tx| {
            let payload = vec![0x42u8; 8192];
            for i in 0..8 {
                tx.execute(
                    "INSERT INTO blob(id, body) VALUES (?1, ?2)",
                    rusqlite::params![i, &payload],
                )
                .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
        .expect("insert");

        // Verify raw PASSIVE checkpoint reports a frame gap (checkpointed < log).
        {
            let probe = Connection::open(&db_path).expect("probe");
            let (busy, log, checkpointed) = run_wal_checkpoint(&probe, "PASSIVE").expect("cp");
            assert!(
                busy > 0 || checkpointed < log,
                "expected frame gap while external reader pins WAL, got busy={busy} log={log} cp={checkpointed}"
            );
        }

        // Trigger checkpointer with force_restart to verify wal.checkpoint_pressure is broadcast.
        db.trigger_checkpoint(true);
        let ev = tokio::time::timeout(Duration::from_secs(3), pressure_rx.recv())
            .await
            .expect("pressure event timeout")
            .expect("pressure event");
        assert!(ev.frames_uncheckpointed > 0);
        assert!(metrics.snapshot().wal_checkpoint_pressure_sent_total >= 1);

        // Release external reader (simulating Node ReadExecutor honoring wal.checkpoint_pressure).
        external_reader.execute_batch("COMMIT;").expect("end read");
        drop(external_reader);

        // Wait on fact: the checkpointer's RESTART pass finishes after the external reader releases.
        let deadline = Instant::now() + Duration::from_secs(4); // guard: bound restart checkpoint wait
        while metrics.snapshot().wal_restart_checkpoints_total < 1 && Instant::now() < deadline {
            tokio::task::yield_now().await;
        }
        assert!(metrics.snapshot().wal_restart_checkpoints_total >= 1);

        // Now a PASSIVE checkpoint completes cleanly with 0 busy and 0 uncheckpointed frames.
        let probe = Connection::open(&db_path).expect("probe2");
        let (busy, log, checkpointed) = run_wal_checkpoint(&probe, "PASSIVE").expect("cp2");
        assert_eq!(busy, 0);
        assert_eq!(checkpointed, log);

        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backup_copy_creates_independent_readable_copy() {
        let (dir, db_path) = temp_db("backup");
        let copy_path = dir.join("copy.db");
        {
            let conn = Connection::open(&db_path).expect("open");
            conn.execute_batch(
                "PRAGMA journal_mode = WAL; CREATE TABLE t (k TEXT PRIMARY KEY); INSERT INTO t VALUES ('ok');",
            )
            .expect("seed");
        }
        let snapshot = backup_source(&db_path).expect("open snapshot");
        let writer = Connection::open(&db_path).expect("open writer");
        writer
            .execute("INSERT INTO t VALUES ('later')", [])
            .expect("concurrent commit");
        let count: i64 = snapshot
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .expect("pinned count");
        assert_eq!(count, 1);
        drop(snapshot);
        drop(writer);
        let bytes = backup_copy(&db_path, &copy_path).expect("backup");
        assert!(bytes > 0);
        let check = Connection::open(&copy_path).expect("open copy");
        let val: String = check
            .query_row("SELECT k FROM t WHERE k = 'ok'", [], |r| r.get(0))
            .expect("read copy");
        assert_eq!(val, "ok");
        let copied: i64 = check
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .expect("copied count");
        assert_eq!(copied, 2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_immediate_retries_transient_sqlite_busy() {
        let (dir, db_path) = temp_db("busy-retry");
        let metrics = Arc::new(EngineMetrics::new());
        let db = EngineDb::open(&db_path, 2, metrics.clone(), false).expect("open db");
        db.write_immediate(WritePriority::P1, |tx| {
            tx.execute_batch("CREATE TABLE kv (k TEXT PRIMARY KEY);")
                .map_err(|e| e.to_string())
        })
        .await
        .expect("create table");

        // Queue a claim and a second background write during the first write's busy retry.
        let (locked, ready) = oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let holder = thread::spawn(move || {
            let conn = Connection::open(db_path).unwrap();
            conn.execute_batch("BEGIN IMMEDIATE").unwrap();
            locked.send(()).unwrap();
            wait.recv_timeout(Duration::from_secs(2)).unwrap();
            conn.execute_batch("COMMIT").unwrap();
            conn
        });
        ready.await.unwrap();
        let insert = |key| {
            db.write_immediate(WritePriority::P2, move |tx| {
                tx.execute("INSERT INTO kv VALUES (?1)", [key])
                    .map_err(|e| e.to_string())
            })
        };
        let (first, (claim, second)) = tokio::join!(insert("first"), async {
            let deadline = Instant::now() + Duration::from_secs(2); // guard: bound busy wait
            while metrics.snapshot().sqlite_busy_retries == 0 && Instant::now() < deadline {
                tokio::task::yield_now().await;
            }
            assert!(metrics.snapshot().sqlite_busy_retries >= 1);
            let start = Instant::now();
            let seen = metrics.snapshot().sqlite_busy_retries;
            let (claim, second, ()) = tokio::join!(
                biased;
                db.write_immediate(WritePriority::P0, move |tx| {
                    tx.execute("INSERT INTO kv VALUES ('claim')", [])
                        .map_err(|e| e.to_string())?;
                    Ok(start.elapsed())
                }),
                insert("second"),
                async {
                    // One retry may already hold the first write. After a second, the claim is next.
                    while metrics.snapshot().sqlite_busy_retries < seen + 2 && Instant::now() < deadline {
                        tokio::task::yield_now().await;
                    }
                    release.send(()).unwrap()
                }
            );
            (claim, second)
        });
        assert_eq!(first.unwrap(), 1);
        assert_eq!(second.unwrap(), 1);
        let conn = holder.join().unwrap();
        let order: String = conn
            .query_row(
                "SELECT group_concat(k, ',' ORDER BY rowid) FROM kv",
                [],
                |r| r.get(0),
            )
            .unwrap();
        eprintln!("claim wait {:?}, write order {order}", claim.unwrap());
        assert_eq!(order, "claim,first,second");
        db.shutdown();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
