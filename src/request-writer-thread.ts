import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { isDatabaseBusy, tuneConnection } from "./db-tuning.js";
import { writeBatch, type RequestWrite, type WriterData, type WriterMessage, type WriterReply } from "./request-writer.js";
import { WalBackpressureError, WalCheckpointer } from "./wal-checkpointer.js";

const { file, identity, state, options, timeout, bump } = workerData as WriterData;
const reply = (message: WriterReply) => parentPort!.postMessage(message);
const stopped = () => Boolean(Atomics.load(state, 0));
const disabled = () => stopped() || Boolean(Atomics.load(state, 2));
function checkFile() {
  const stat = statSync(file, { bigint: true });
  if (identity !== `${stat.dev}:${stat.ino}`) throw Error("The console database changed");
}
checkFile();
const db = new DatabaseSync(file);
checkFile();
tuneConnection(db);
db.exec(`PRAGMA busy_timeout = ${timeout}; PRAGMA wal_autocheckpoint = 0`);
if (db.prepare("PRAGMA synchronous").get()?.["synchronous"] !== 2 || db.prepare("PRAGMA journal_mode").get()?.["journal_mode"] !== "wal") {
  throw Error("The request writer requires WAL with synchronous FULL");
}
let pressured = false;
let pending: RequestWrite[] | undefined;
let retry: NodeJS.Timeout | undefined;
const wal = new WalCheckpointer(db, file, Number(db.prepare("PRAGMA page_size").get()?.["page_size"]), {
  ...options, disabled: disabled(),
  onCheckpoint: checkpoint => reply({ checkpoint }),
  onPressure: pressure => {
    reply({ pressure });
    if (pressure.action === "backpressure") { pressured = true; scheduleProbe(); }
  },
}, disabled);
wal.markInitialDirty();

// A refused main-thread write cannot run the recovery probe. Keep probing here until readers let go.
function scheduleProbe() {
  if (stopped()) return;
  retry ??= setTimeout(() => {
    retry = undefined;
    if (stopped()) return;
    if (disabled()) wal.setDisabled(true);
    attempt();
  }, 100);
}

function attempt() {
  if (stopped()) return;
  try { wal.assertWriteAllowed(); }
  catch (error) {
    if (!(error instanceof WalBackpressureError)) throw error;
    scheduleProbe();
    return;
  }
  if (pressured) { pressured = false; reply("clear"); }
  if (!pending || stopped()) return;
  try {
    db.exec("BEGIN IMMEDIATE");
    if (stopped()) return db.exec("ROLLBACK");
    const first = writeBatch(db, pending, bump);
    Atomics.store(state, 1, BigInt(first));
    db.exec("COMMIT");
    // A batch with no ledger rows has no ids to check on recovery.
    if (!first) Atomics.store(state, 1, -1n);
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    if (!isDatabaseBusy(error)) throw error;
    // Keep this batch and yield so a handover or stop can run between attempts.
    reply("busy");
    scheduleProbe();
    return;
  }
  pending = undefined;
  reply("saved");
  if (!disabled()) wal.onCommit();
}

parentPort!.on("message", (message: WriterMessage) => {
  if (stopped() && message !== "close") return;
  if (disabled() === wal.isEnabled()) wal.setDisabled(disabled());
  if (message === "close") {
    clearTimeout(retry);
    wal.close();
    db.close();
    parentPort!.close();
  } else if (message === "commit") {
    Atomics.store(state, 3, 0n);
    if (!disabled()) wal.onCommit();
  } else if (message === "toggle") {
    if (wal.isEnabled()) wal.markInitialDirty();
    attempt();
  } else {
    pending = message;
    attempt();
  }
});
reply("ready");
