pub mod backup;
pub mod checkout_cleanup;
pub mod db;
pub mod git_guard;
pub mod git_view;
pub mod guard;
pub mod housekeeping;
pub mod ipc;
pub mod landed_cleanup;
pub mod ledger;
pub mod liveness;
pub mod metrics;
pub mod projection;
pub mod retention;
pub mod runhost_watch;
pub mod scheduler;
pub mod storage_sweep;
pub mod supervise;
pub mod worktree_pool;

use serde::Deserialize;

const SCHEMA_CONTRACT_JSON: &str = include_str!("schema-contract.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaContract {
    pub schema_version: u32,
    pub baseline_shape_sha256: String,
    pub min_sqlite_version_number: i32,
}

pub fn schema_contract() -> SchemaContract {
    serde_json::from_str(SCHEMA_CONTRACT_JSON).expect("embedded schema-contract.json must be valid")
}

pub fn version_line() -> Result<String, String> {
    let sqlite_ver = db::verify_sqlite_floor()?;
    let contract = schema_contract();
    Ok(format!(
        "toolroll-engine {} schema {} shape {} sqlite {}",
        env!("CARGO_PKG_VERSION"),
        contract.schema_version,
        contract.baseline_shape_sha256,
        sqlite_ver
    ))
}
