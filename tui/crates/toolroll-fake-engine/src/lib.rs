//! A stand-in Toolroll console for the terminal workbench's tests and the PTY harness: the engine API's routes over
//! real HTTP on 127.0.0.1, answering from the contract's own fixtures (test/fixtures/engine-api/) shaped into a small
//! scenario, with the same session rules a client must follow (one-time link, cookie, form token, mutation key).
//! Never shipped.
use axum::body::{Body, Bytes};
use axum::extract::{Path, Query, State as AxState};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use tokio::sync::broadcast;

pub const COOKIE: &str = "standing-orders_session";
pub const SESSION: &str = "5555555555555555555555555555555555555555555555555555555555555555";
pub const CSRF: &str = "6666666666666666666666666666666666666666666666666666666666666666";
pub const KEY: &str = "7777777777777777777777777777777777777777777777777777777777777777";
pub const CODE: &str = "Fake_one-time_code_for_the_terminal_tests00";

mod acts;
mod fixtures;
mod routes;
mod term_ws;

pub use fixtures::*;

/// One act the client posted: its path, its form fields, and whether it carried the session's credentials.
#[derive(Debug, Clone)]
pub struct Act {
    pub path: String,
    pub fields: Vec<(String, String)>,
    pub keyed: bool,
    pub csrf_ok: bool,
    pub cookie_ok: bool,
    pub in_place: bool,
}

impl Act {
    pub fn field(&self, name: &str) -> Option<&str> {
        self.fields
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug)]
pub struct State {
    pub work: Value,
    /// The agents read (GET /engine/agents).
    pub agents: Value,
    /// The central Lead chat read (GET /engine/chat).
    pub lead_chat: Value,
    pub steps: HashMap<String, Value>,
    pub diffs: HashMap<String, Value>,
    pub diff_files: HashMap<String, Value>,
    /// Each file's lines at the result's head ("task:file"), for context reads.
    pub contexts: HashMap<String, Vec<String>>,
    /// Context reads answer this much later (a slow read, for "a stale answer is dropped").
    pub context_delay_ms: u64,
    /// Each run's main records, and whether it is still live.
    pub live: HashMap<i64, (Vec<Value>, bool)>,
    pub sub: HashMap<i64, Vec<Value>>,
    pub contract: String,
    pub acts: Vec<Act>,
    /// Every act refused with this status and these words (None: kept).
    pub refuse_acts: Option<(u16, String)>,
    /// A models save refused as Settings does (a redirect with `problem`), with these words.
    pub refuse_models: Option<String>,
    /// How many times the Agents screen asked to look again (POST /engine/agents/check).
    pub agent_checks: usize,
    /// The models read (GET /engine/models).
    pub models: Value,
    /// Only completions refused so (a note saved, then Accept refused).
    pub refuse_complete: Option<(u16, String)>,
    /// Notes the console saved, by the request identity they came with (an unchanged retry saves nothing more, as the
    /// real console's sourceKey replay does): (request, note, a revision).
    pub notes_saved: Vec<(String, String, bool)>,
    /// Every read and act answers 401 (the console no longer holds the session).
    pub session_ended: bool,
    pub redeemed: bool,
    /// Reads of each path (for "re-read on change" assertions).
    pub reads: HashMap<String, usize>,
    /// Live terminals (GET /term/state's sessions; a take-over adds one, T4).
    pub terms: Vec<Value>,
    /// What a terminal shows when attached, before `hello` (the screen as it was), in chunks.
    pub term_screen: Vec<Vec<u8>>,
    /// The scripted PTY stream after `hello`: each chunk, then this many microseconds.
    pub term_stream: Vec<Vec<u8>>,
    pub term_stream_gap_us: u64,
    /// The stream is sent this many times over (a sustained stream without holding it all in memory).
    pub term_stream_repeat: usize,
    /// Paced to this many bytes a second instead of the gap (0: the gap): each chunk waits until the stream is due, and a
    /// stream held back (the client not reading) carries on from where it is rather than bursting to catch up.
    pub term_stream_rate: u64,
    /// Set to stop the stream early; then (or when it runs out) `term_stream_end` is written last.
    pub term_stream_stop: bool,
    pub term_stream_end: Vec<u8>,
    /// What the stream measured: its own bytes, when it started, and when it stopped.
    pub term_stream_bytes: u64,
    pub term_stream_started: Option<std::time::Instant>,
    pub term_stream_ended: Option<std::time::Instant>,
    /// Every output byte a terminal socket sent (the screen as it was, the stream, typed redraws and echoes).
    pub term_bytes_sent: u64,
    /// Typed input comes back as output (a shell with echo on: Enter as CR LF).
    pub term_echo: bool,
    /// A full-screen program instead (the harness's busy terminal): typed input is redrawn on the terminal's fixed top
    /// line as `⌁ <everything typed>`, and each stream chunk scrolls only the rows under it (a scroll region kept at the
    /// terminal's current size).
    pub term_full_screen: bool,
    /// Every text frame a terminal client sent, and how many attaches were accepted.
    pub term_frames: Vec<String>,
    /// When each typed-input frame arrived (the harness splits key → echo into its way there and back).
    pub term_input_at: Vec<std::time::Instant>,
    /// When each typed input's redraw (a full-screen terminal's) was written to the socket.
    pub term_redraw_at: Vec<std::time::Instant>,
    pub term_attaches: usize,
    /// The socket upgrades refused, with their status.
    pub term_refusals: Vec<u16>,
    /// The person's Flexible threads (GET /agents/live/threads); None: Flexible isn't available, as in this build.
    pub threads: Option<Value>,
    /// What a new thread still needs, as the console names it (`next` on the start's refusal): set, every start is
    /// refused with it (the console's readiness: on → your own Claude sign-in → the project's terms).
    pub thread_next: Option<String>,
    /// Each thread's LiveSession window (GET /agents/live/thread/<id>).
    pub thread_windows: HashMap<String, Value>,
    /// The approval waiting on a task (GET /t/<task>/approval, by the address's task), as the console's card says it;
    /// absent: nothing waits. A send back of t-done files one (as the console's revision, planned with the terms kept).
    pub approvals: HashMap<String, Value>,
    /// Every nonce a card minted, with the task and digest it was minted for and whether a yes spent it.
    pub nonces: Vec<(String, String, String, bool)>,
    /// Live Fleet overview snapshot (`GET /agents/live`).
    pub live_fleet: Value,
    /// Per-task handoff previews (`GET /engine/tasks/:id/handoff-preview`).
    pub handoff_previews: HashMap<String, Value>,
    /// Per-task or direct-chat relay chains updated by `POST /engine/.../handoff`.
    pub handoff_relay_chains: HashMap<String, Vec<String>>,
    /// Direct chats list (`GET /engine/direct-chats`).
    pub direct_chats: Value,
    /// Active Lead provider set via `POST /engine/lead/provider` or `/settings/lead/on`.
    pub lead_provider: Option<(String, Option<String>)>,
    /// When true, `POST /engine/lead/provider` returns 404 to test graceful fallback to `/settings/lead/on`.
    pub legacy_lead_provider_only: bool,
    /// When true, `/engine/chat/take-back` and `/chat/take-back` return 404 to test graceful fallback.
    pub take_back_unsupported: bool,
    /// Text returned by `POST /engine/chat/take-back`.
    pub take_back_text: String,
    /// When true, `/engine/directions` and `/api/directions` return 404 to test graceful fallback.
    pub directions_unsupported: bool,
    /// Standing directions returned by `GET /engine/directions` and appended by `POST /engine/directions`.
    pub directions: Vec<Value>,
    /// Recorded JSON POST requests `(path, body)` for integration test assertions.
    pub json_posts: Vec<(String, Value)>,
}

impl State {
    fn bump(&mut self, path: &str) {
        *self.reads.entry(path.to_string()).or_default() += 1;
    }
}

#[derive(Clone)]
pub(crate) enum LiveMsg {
    Change(String),
    Turn { room: String, payload: Value },
}

#[derive(Clone)]
pub(crate) struct Shared {
    state: Arc<Mutex<State>>,
    changes: broadcast::Sender<LiveMsg>,
}

pub struct FakeEngine {
    pub addr: SocketAddr,
    pub state: Arc<Mutex<State>>,
    changes: broadcast::Sender<LiveMsg>,
}

impl FakeEngine {
    /// Serve `state` on 127.0.0.1 (`port` 0: any free one) from the current tokio runtime.
    pub async fn start(state: State, port: u16) -> FakeEngine {
        let state = Arc::new(Mutex::new(state));
        let (changes, _) = broadcast::channel(4096);
        let shared = Shared {
            state: state.clone(),
            changes: changes.clone(),
        };

        let app = routes::router(shared);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("bind");
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        FakeEngine {
            addr,
            state,
            changes,
        }
    }

    pub fn link(&self) -> String {
        format!("http://127.0.0.1:{}/login/once/{CODE}", self.addr.port())
    }

    /// Say on `/live` that a room changed.
    pub fn change(&self, room: &str) {
        let _ = self.changes.send(LiveMsg::Change(room.to_string()));
    }

    /// Stream a live Lead reply snapshot (`event: turn`) on `/live`.
    pub fn emit_turn(&self, room: &str, mut payload: Value) {
        if let Some(obj) = payload.as_object_mut() {
            obj.insert("room".into(), json!(room));
        }
        let _ = self.changes.send(LiveMsg::Turn {
            room: room.to_string(),
            payload,
        });
    }

    /// Append records to a run's main window and say its room changed.
    pub fn push_records(&self, run: i64, records: Vec<Value>) {
        self.state
            .lock()
            .unwrap()
            .live
            .entry(run)
            .or_insert_with(|| (Vec::new(), true))
            .0
            .extend(records);
        self.change(&format!("agent:{run}"));
    }

    pub fn acts(&self) -> Vec<Act> {
        self.state.lock().unwrap().acts.clone()
    }
}

pub(crate) fn cookie_ok(headers: &HeaderMap) -> bool {
    let want = format!("{COOKIE}={SESSION}");
    headers
        .get("cookie")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|c| c.split("; ").any(|p| p == want))
}

pub(crate) fn json_answer(status: u16, value: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap(),
        [("content-type", "application/json; charset=utf-8")],
        value.to_string(),
    )
        .into_response()
}

/// The session check every read makes: 401 once the console no longer holds it, a sign-in redirect without the cookie.
#[allow(clippy::result_large_err)]
pub(crate) fn admitted(s: &Shared, headers: &HeaderMap, path: &str) -> Result<(), Response> {
    let mut st = s.state.lock().unwrap();
    st.bump(path);
    if st.session_ended {
        return Err(json_answer(401, json!({ "error": "session" })));
    }
    if !cookie_ok(headers) {
        return Err((StatusCode::SEE_OTHER, [("location", "/login")]).into_response());
    }
    Ok(())
}
