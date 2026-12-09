//! Structured engine observability and backpressure metrics.
//! Exposed on `GET /v1/metrics` and logged periodically for shadow-run analysis.

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

const SAMPLE_WINDOW: usize = 512;

#[derive(Debug, Default)]
struct RollingSamples {
    values: VecDeque<u64>,
}

impl RollingSamples {
    fn record(&mut self, value: u64) {
        if self.values.len() >= SAMPLE_WINDOW {
            self.values.pop_front();
        }
        self.values.push_back(value);
    }

    fn summary(&self) -> Quantiles {
        if self.values.is_empty() {
            return Quantiles::default();
        }
        let mut sorted: Vec<u64> = self.values.iter().copied().collect();
        sorted.sort_unstable();
        let len = sorted.len();
        let at = |pct: usize| sorted[((len - 1) * pct) / 100];
        Quantiles {
            count: len as u64,
            p50: at(50),
            p95: at(95),
            p99: at(99),
            max: *sorted.last().unwrap_or(&0),
        }
    }
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
pub struct Quantiles {
    pub count: u64,
    pub p50: u64,
    pub p95: u64,
    pub p99: u64,
    pub max: u64,
}

#[derive(Debug, Default)]
pub struct EngineMetrics {
    runtime_lag_ms: Mutex<RollingSamples>,
    runtime_blocks_over_250ms: AtomicU64,
    writer_queue_depth: AtomicU64,
    writer_queue_age_p0_ms: Mutex<RollingSamples>,
    writer_queue_age_p1_ms: Mutex<RollingSamples>,
    writer_queue_age_p2_ms: Mutex<RollingSamples>,
    write_txn_ms: Mutex<RollingSamples>,
    sqlite_busy_retries: AtomicU64,
    wal_size_bytes: AtomicU64,
    wal_frames_log: AtomicU64,
    wal_frames_checkpointed: AtomicU64,
    wal_frames_uncheckpointed: AtomicU64,
    wal_reader_pin_age_ms: AtomicU64,
    wal_checkpoint_ms: Mutex<RollingSamples>,
    wal_checkpoint_pinned_total: AtomicU64,
    wal_checkpoint_pressure_sent_total: AtomicU64,
    wal_restart_checkpoints_total: AtomicU64,
    oldest_eligible_task_age_ms: AtomicU64,
    dispatch_pop_us: Mutex<RollingSamples>,
    projection_recompute_us: Mutex<RollingSamples>,
    projection_drift_repaired_total: AtomicU64,
    engine_dirty_lag_rows: AtomicU64,
    git_pinned_ms: Mutex<RollingSamples>,
    run_host_event_lag_ms: Mutex<RollingSamples>,
}

#[derive(Debug, Serialize)]
pub struct MetricsSnapshot {
    pub engine_runtime_lag_ms: Quantiles,
    pub runtime_blocks_over_250ms: u64,
    pub writer_queue_depth: u64,
    pub writer_queue_age_p0_ms: Quantiles,
    pub writer_queue_age_p1_ms: Quantiles,
    pub writer_queue_age_p2_ms: Quantiles,
    pub write_txn_ms: Quantiles,
    pub sqlite_busy_retries: u64,
    pub wal_size_bytes: u64,
    pub wal_frames_log: u64,
    pub wal_frames_checkpointed: u64,
    pub wal_frames_uncheckpointed: u64,
    pub wal_reader_pin_age_ms: u64,
    pub wal_checkpoint_ms: Quantiles,
    pub wal_checkpoint_pinned_total: u64,
    pub wal_checkpoint_pressure_sent_total: u64,
    pub wal_restart_checkpoints_total: u64,
    pub oldest_eligible_task_age_ms: u64,
    pub dispatch_pop_us: Quantiles,
    pub projection_recompute_us: Quantiles,
    pub projection_drift_repaired_total: u64,
    pub engine_dirty_lag_rows: u64,
    pub git_pinned_ms: Quantiles,
    pub run_host_event_lag_ms: Quantiles,
}

impl EngineMetrics {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_runtime_lag_ms(&self, ms: u64) {
        if let Ok(mut g) = self.runtime_lag_ms.lock() {
            g.record(ms);
        }
        if ms > 250 {
            self.runtime_blocks_over_250ms
                .fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn set_writer_queue_depth(&self, depth: u64) {
        self.writer_queue_depth.store(depth, Ordering::Relaxed);
    }

    pub fn record_writer_queue_age_ms(&self, priority: u8, ms: u64) {
        let target = match priority {
            0 => &self.writer_queue_age_p0_ms,
            1 => &self.writer_queue_age_p1_ms,
            _ => &self.writer_queue_age_p2_ms,
        };
        if let Ok(mut g) = target.lock() {
            g.record(ms);
        }
    }

    pub fn record_write_txn_ms(&self, ms: u64) {
        if let Ok(mut g) = self.write_txn_ms.lock() {
            g.record(ms);
        }
    }

    pub fn inc_busy_retry(&self) {
        self.sqlite_busy_retries.fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_wal_checkpoint(&self, ms: u64, size_bytes: u64, log: u64, checkpointed: u64) {
        if let Ok(mut g) = self.wal_checkpoint_ms.lock() {
            g.record(ms);
        }
        self.wal_size_bytes.store(size_bytes, Ordering::Relaxed);
        self.wal_frames_log.store(log, Ordering::Relaxed);
        self.wal_frames_checkpointed
            .store(checkpointed, Ordering::Relaxed);
        self.wal_frames_uncheckpointed
            .store(log.saturating_sub(checkpointed), Ordering::Relaxed);
    }

    pub fn set_wal_reader_pin_age_ms(&self, ms: u64) {
        self.wal_reader_pin_age_ms.store(ms, Ordering::Relaxed);
    }

    pub fn inc_wal_checkpoint_pinned(&self) {
        self.wal_checkpoint_pinned_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn inc_wal_checkpoint_pressure_sent(&self) {
        self.wal_checkpoint_pressure_sent_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn inc_wal_restart_checkpoint(&self) {
        self.wal_restart_checkpoints_total
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn set_oldest_eligible_task_age_ms(&self, ms: u64) {
        self.oldest_eligible_task_age_ms
            .store(ms, Ordering::Relaxed);
    }

    pub fn record_dispatch_pop_us(&self, us: u64) {
        if let Ok(mut g) = self.dispatch_pop_us.lock() {
            g.record(us);
        }
    }

    pub fn record_projection_recompute_us(&self, us: u64) {
        if let Ok(mut g) = self.projection_recompute_us.lock() {
            g.record(us);
        }
    }

    pub fn add_projection_drift_repaired(&self, n: u64) {
        self.projection_drift_repaired_total
            .fetch_add(n, Ordering::Relaxed);
    }

    pub fn set_engine_dirty_lag_rows(&self, rows: u64) {
        self.engine_dirty_lag_rows.store(rows, Ordering::Relaxed);
    }

    pub fn record_git_pinned_ms(&self, ms: u64) {
        if let Ok(mut g) = self.git_pinned_ms.lock() {
            g.record(ms);
        }
    }

    pub fn record_run_host_event_lag_ms(&self, ms: u64) {
        if let Ok(mut g) = self.run_host_event_lag_ms.lock() {
            g.record(ms);
        }
    }

    pub fn snapshot(&self) -> MetricsSnapshot {
        let sum = |m: &Mutex<RollingSamples>| m.lock().map(|g| g.summary()).unwrap_or_default();
        MetricsSnapshot {
            engine_runtime_lag_ms: sum(&self.runtime_lag_ms),
            runtime_blocks_over_250ms: self.runtime_blocks_over_250ms.load(Ordering::Relaxed),
            writer_queue_depth: self.writer_queue_depth.load(Ordering::Relaxed),
            writer_queue_age_p0_ms: sum(&self.writer_queue_age_p0_ms),
            writer_queue_age_p1_ms: sum(&self.writer_queue_age_p1_ms),
            writer_queue_age_p2_ms: sum(&self.writer_queue_age_p2_ms),
            write_txn_ms: sum(&self.write_txn_ms),
            sqlite_busy_retries: self.sqlite_busy_retries.load(Ordering::Relaxed),
            wal_size_bytes: self.wal_size_bytes.load(Ordering::Relaxed),
            wal_frames_log: self.wal_frames_log.load(Ordering::Relaxed),
            wal_frames_checkpointed: self.wal_frames_checkpointed.load(Ordering::Relaxed),
            wal_frames_uncheckpointed: self.wal_frames_uncheckpointed.load(Ordering::Relaxed),
            wal_reader_pin_age_ms: self.wal_reader_pin_age_ms.load(Ordering::Relaxed),
            wal_checkpoint_ms: sum(&self.wal_checkpoint_ms),
            wal_checkpoint_pinned_total: self.wal_checkpoint_pinned_total.load(Ordering::Relaxed),
            wal_checkpoint_pressure_sent_total: self
                .wal_checkpoint_pressure_sent_total
                .load(Ordering::Relaxed),
            wal_restart_checkpoints_total: self
                .wal_restart_checkpoints_total
                .load(Ordering::Relaxed),
            oldest_eligible_task_age_ms: self.oldest_eligible_task_age_ms.load(Ordering::Relaxed),
            dispatch_pop_us: sum(&self.dispatch_pop_us),
            projection_recompute_us: sum(&self.projection_recompute_us),
            projection_drift_repaired_total: self
                .projection_drift_repaired_total
                .load(Ordering::Relaxed),
            engine_dirty_lag_rows: self.engine_dirty_lag_rows.load(Ordering::Relaxed),
            git_pinned_ms: sum(&self.git_pinned_ms),
            run_host_event_lag_ms: sum(&self.run_host_event_lag_ms),
        }
    }
}
