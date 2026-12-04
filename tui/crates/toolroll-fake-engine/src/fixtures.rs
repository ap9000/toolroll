use super::*;

pub fn fixtures_dir() -> String {
    concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../test/fixtures/engine-api/"
    )
    .to_string()
}

pub fn fixture(name: &str) -> Value {
    serde_json::from_str(
        &std::fs::read_to_string(format!("{}{name}", fixtures_dir())).expect("fixture"),
    )
    .expect("fixture json")
}

/// A new thread's terms card key (32 hex, as the console's summary keys are).
pub const START_KEY: &str = "5ea1ed0f5ea1ed0f5ea1ed0f5ea1ed0f";

/// A new thread's terms card, line by line as the console sends it (approval-summary.ts summaryLines): realistic words,
/// long enough that a 30-line window has to scroll to its end.
pub fn start_card_lines() -> Vec<String> {
    [
        "  Project      shop",
        "               /home/me/shop",
        "  Level        Full access: no permission prompts inside the sandbox",
        "               Full access removes the agent's permission prompts inside the sandbox only. It never lets the agent leave the sandbox, use your keychain or SSH agent, read or change Toolroll's own data, write to your repository directly, or change how agents are started. It covers the agent's own tools, its MCP servers and plugins, and every program they start. Answering an agent's request never runs anything outside the sandbox, and if the sandbox can't hold, the thread doesn't run.",
        "  Agent        Claude Sonnet 5.5, signed in through Toolroll's relay",
        "               Your Claude login stays with Toolroll and never enters the agent; each call is checked and counted.",
        "               Billed to your Claude plan (Toolroll's setup-token sign-in).",
        "  Works in     its own copy of this repository, on its own branch",
        "               Your repository changes only when you Ship.",
        "  Network      npm",
        "               Nothing on this computer is reachable (no local services, keychain, SSH agent or saved sign-ins).",
        "  Limits       150 turns a day for you, 300 turns a day in this project, 3 threads at once",
        "               Turn limits are hard. A limit on turns doesn't limit what one turn costs.",
        "               No dollar limit: a turn runs until it finishes.",
        "               If Toolroll can't measure what a turn on an API key cost, that turn holds the monthly budgets it counts toward until the month ends, and a daily dollar limit until the next day (UTC).",
        "  Ship         One press. Toolroll merges only when the project's required check passes on that exact commit. A failed or missing check never merges, there is no merge anyway, and any change to the commit cancels it.",
        "  Terms        this project's Flexible terms, turned on by alex",
        "               They last until someone turns them off or lowers them, or alex's account or access changes.",
        "  Note         The agent can read this repository's whole history, not just the commit it starts from.",
        "  Note         Anything it reads can end up in what it writes: its messages and its commits. Toolroll checks for secrets before Ship, but that isn't a guarantee.",
    ]
    .iter()
    .map(|l| l.to_string())
    .collect()
}

/// The terminal a take-over of the result waiting starts (32 hex, as the console's ids are).
pub const TERM_ID: &str = "0123456789abcdef0123456789abcdef";

/// The terminal session a take-over of (task, run) is listed as.
pub fn term_session(task: &str, run: i64) -> Value {
    let mut one = fixture("term-state.json")["sessions"][0].clone();
    one["id"] = json!(TERM_ID);
    one["task"] = json!(task);
    one["run"] = json!(run);
    one
}

/// The contract digest the fixtures were written against.
pub fn contract_digest() -> String {
    include_str!("../../toolroll-api/src/contract-digest.txt")
        .trim()
        .to_string()
}

pub(super) const AT: &str = "2026-11-14T12:00:00.000Z";

#[allow(clippy::too_many_arguments)]
fn row(
    id: &str,
    title: &str,
    group: &str,
    label: &str,
    tone: &str,
    word: &str,
    detail: &str,
    age: &str,
    need: Value,
) -> Value {
    let mut r = fixture("work-rows.json")["rows"][1].clone();
    r["id"] = json!(id);
    r["title"] = json!(title);
    r["href"] = json!(format!("/t/{id}"));
    r["project"] = json!("shop");
    r["age"] = json!(age);
    r["status"] = json!({ "label": label, "tone": tone, "token": format!("assignment-{}", group) });
    // The chip's tone and the rank as Work gives them (contract: WORK_WORD_TONES; rank 0 waits, 1 runs, 3 finished).
    let word_tone = match tone {
        "attention" => "ask",
        "live" => "live",
        "done" => "done",
        "problem" => "failed",
        _ => "",
    };
    r["word"] = json!({ "word": word, "tone": word_tone });
    r["rank"] = json!(match (group, tone) {
        ("decide" | "review" | "unblock", _) => 0,
        ("building", _) | (_, "live") => 1,
        (_, "done") => 3,
        _ => 2,
    });
    r["group"] = json!(group);
    r["detail"] = json!(detail);
    r["ask"] = if need.is_null() {
        Value::Null
    } else {
        need["ask"].clone()
    };
    r["chip"] = if need.is_null() {
        Value::Null
    } else {
        json!(word)
    };
    r["need"] = need;
    r
}

pub(super) fn need(id: &str, title: &str, ask: &str, line: &str, question: Value) -> Value {
    let mut n = fixture("work-rows.json")["rows"][0]["need"].clone();
    n["id"] = json!(id);
    n["title"] = json!(title);
    n["href"] = json!(format!("/t/{id}"));
    n["ask"] = json!(ask);
    n["group"] = json!(if ask == "answer" { "decide" } else { "review" });
    n["line"] = json!(line);
    n["question"] = question;
    n
}

/// The scenario's work list: one question, one result to check, two builds working, one finished today.
pub fn scenario_work() -> Value {
    let mut w = fixture("work-rows.json");
    let question = json!({ "id": 31, "text": "Keep the legacy /login?return= alias?", "recap": "The old alias still has callers.",
        "options": [
            { "id": "yes", "label": "Keep it", "consequence": "Adds a deprecation log line.", "recommended": true },
            { "id": "no", "label": "Remove it", "consequence": "Old links stop working.", "recommended": false },
            { "id": "later", "label": "Ask me later", "consequence": "The build waits.", "recommended": false } ] });
    w["projectName"] = json!("shop");
    w["project"] = json!("/home/me/shop");
    w["needsCount"] = json!(2);
    w["rows"] = json!([
        row(
            "t-ask",
            "Fix the login redirect",
            "decide",
            "Needs you",
            "attention",
            "Question",
            "The agent asked a question.",
            "3m ago",
            need(
                "t-ask",
                "Fix the login redirect",
                "answer",
                "Keep the legacy /login?return= alias?",
                question
            )
        ),
        row(
            "t-done",
            "Add CSV export",
            "review",
            "Needs you",
            "attention",
            "Result",
            "Ready for you to check.",
            "12m ago",
            need(
                "t-done",
                "Add CSV export",
                "review",
                "Ready for you to check.",
                Value::Null
            )
        ),
        row(
            "t-live",
            "Upgrade the test runner",
            "building",
            "Building",
            "live",
            "Building",
            "An agent is working on it.",
            "2m ago",
            Value::Null
        ),
        row(
            "t-rate",
            "Rate-limit middleware",
            "building",
            "Planning",
            "live",
            "Planning",
            "An agent is planning it.",
            "7m ago",
            Value::Null
        ),
        row(
            "t-old",
            "Bump dependencies",
            "rest",
            "Complete",
            "done",
            "Complete",
            "Accepted.",
            "3h ago",
            Value::Null
        ),
    ]);
    w["groups"] = json!([{ "key": "decide", "label": "Decide", "count": 1 }, { "key": "review", "label": "Review", "count": 1 },
        { "key": "building", "label": "Building", "count": 2 }, { "key": "rest", "label": "Recent", "count": 1 }]);
    w["needs"] = json!([]);
    w
}

/// An empty work list (a new install).
pub fn empty_work() -> Value {
    let mut w = scenario_work();
    w["rows"] = json!([]);
    w["groups"] = Value::Null;
    w["needsCount"] = json!(0);
    w
}

pub fn steps_for(task: &str, title: &str, live_run: Option<i64>, review: Option<i64>) -> Value {
    let mut s = fixture(if live_run.is_some() {
        "step-cards-plan-first.json"
    } else {
        "step-cards-just-code.json"
    });
    s["task"]["id"] = json!(task);
    s["task"]["root"] = json!(task);
    s["task"]["title"] = json!(title);
    s["task"]["project"] = json!("/home/me/shop");
    s["room"] = json!(format!("task:{task}"));
    s["liveRun"] = json!(live_run);
    if let Some(run) = live_run {
        // Plan done, build running now, on claude sonnet.
        for card in s["cards"].as_array_mut().unwrap().iter_mut() {
            match card["key"].as_str().unwrap() {
                "plan" | "approve" => {
                    card["state"] = json!("done");
                    card["mark"] = json!("done");
                    card["startedAt"] = json!(AT);
                    card["latestStartedAt"] = json!(AT);
                    card["finishedAt"] = json!(AT);
                }
                "build" => {
                    card["state"] = json!("current");
                    card["mark"] = json!("live");
                    card["sentence"] = json!("Building now");
                    card["agent"] = json!({ "provider": "claude", "model": "sonnet" });
                    card["startedAt"] = json!(AT);
                    card["latestStartedAt"] = json!(AT);
                    card["finishedAt"] = Value::Null;
                    card["costUsd"] = json!(0.31);
                    card["runs"] = json!([run]);
                }
                _ => {}
            }
        }
    }
    s["review"] = match review {
        Some(run) => json!({ "run": run, "receipt": "a".repeat(64), "source": "b".repeat(64),
            "accept": { "owed": null, "blockers": [], "needs": null } }),
        None => Value::Null,
    };
    s
}

fn record(i: usize) -> Value {
    match i % 5 {
        0 => {
            json!({ "k": "say", "at": AT, "t": [format!("Working on step {i}: the redirect keeps ?next now.")] })
        }
        1 => {
            json!({ "k": "step", "at": AT, "id": format!("s{i}"), "kind": "edit", "target": format!("src/auth/redirect-{}.ts", i % 7) })
        }
        2 => {
            json!({ "k": "done", "at": AT, "id": format!("s{}", i - 1), "ok": true, "out": ["+14 −3"] })
        }
        3 => {
            json!({ "k": "step", "at": AT, "id": format!("s{i}"), "kind": "command", "target": "npm test" })
        }
        _ => {
            json!({ "k": "done", "at": AT, "id": format!("s{}", i - 1), "ok": true, "out": ["212 passed (3.1 s)"] })
        }
    }
}

/// `n` records of a busy build (say / edit / command, each step done).
pub fn busy_records(from: usize, n: usize) -> Vec<Value> {
    (from..from + n).map(record).collect()
}

pub const LIVE_RUN: i64 = 7;
pub const RESULT_RUN: i64 = 2;

pub fn scenario() -> State {
    let mut steps = HashMap::new();
    steps.insert(
        "t-ask".into(),
        steps_for("t-ask", "Fix the login redirect", Some(9), None),
    );
    steps.insert(
        "t-done".into(),
        steps_for("t-done", "Add CSV export", None, Some(RESULT_RUN)),
    );
    steps.insert(
        "t-live".into(),
        steps_for("t-live", "Upgrade the test runner", Some(LIVE_RUN), None),
    );
    steps.insert(
        "t-rate".into(),
        steps_for("t-rate", "Rate-limit middleware", None, None),
    );
    steps.insert(
        "t-old".into(),
        steps_for("t-old", "Bump dependencies", None, None),
    );
    let mut diffs = HashMap::new();
    let mut d = fixture("result-diff.json");
    d["task"] = json!("t-done");
    d["run"] = json!(RESULT_RUN);
    diffs.insert("t-done".into(), d);
    let mut diff_files = HashMap::new();
    for f in 0..2 {
        let mut one = fixture("result-diff-file.json");
        one["task"] = json!("t-done");
        one["run"] = json!(RESULT_RUN);
        if f == 1 {
            one["file"]["file"] = json!(1);
            one["file"]["path"] = json!("README.md");
            one["file"]["oldPath"] = json!("README.md");
            one["file"]["hunks"] = json!([{ "header": "@@ -1 +1,2 @@", "lines": [
                { "kind": "context", "text": "# Shop", "oldLine": 1, "newLine": 1 },
                { "kind": "addition", "text": "Totals include tax.", "oldLine": null, "newLine": 2 } ] }]);
        }
        diff_files.insert(format!("t-done:{f}"), one);
    }
    // src/total.ts as the result left it (the fixture's hunk is its lines 1-3), and README.md.
    let mut contexts = HashMap::new();
    let mut total: Vec<String> = vec![
        "export function total(items) {".into(),
        "  return sum(items) + tax(items);".into(),
        "}".into(),
        "".into(),
        "export function tax(items) {".into(),
        "  return sum(items) * 0.2;".into(),
        "}".into(),
    ];
    total.extend((8..=60).map(|n| format!("// line {n}")));
    contexts.insert("t-done:0".to_string(), total);
    contexts.insert(
        "t-done:1".to_string(),
        vec!["# Shop".into(), "Totals include tax.".into()],
    );
    let mut live = HashMap::new();
    let main = vec![
        json!({ "k": "open", "at": AT, "detail": "base" }),
        json!({ "k": "start", "at": AT }),
        json!({ "k": "say", "at": AT, "t": ["Reading the test setup before switching runners."] }),
        json!({ "k": "step", "at": AT, "id": "e1", "kind": "edit", "target": "vitest.config.ts" }),
        json!({ "k": "done", "at": AT, "id": "e1", "ok": true, "out": ["+14 −3"] }),
        json!({ "k": "step", "at": AT, "id": "d1", "kind": "delegate", "target": "Check the CSV export edge cases" }),
        json!({ "k": "step", "at": AT, "id": "c1", "kind": "command", "target": "npm test" }),
        json!({ "k": "done", "at": AT, "id": "c1", "ok": true, "out": ["212 passed (3.1 s)"] }),
        json!({ "k": "say", "at": AT, "t": ["Tests pass on the new runner. Removing the old config next."] }),
    ];
    live.insert(LIVE_RUN, (main, true));
    let mut sub = HashMap::new();
    sub.insert(LIVE_RUN, vec![
        json!({ "k": "child", "s": 1, "at": AT, "parent": "d1", "desc": "Check the CSV export edge cases" }),
        json!({ "k": "say", "at": AT, "t": ["Empty rows export as a header line only."], "s": 1 }),
        json!({ "k": "step", "at": AT, "id": "r1", "kind": "read", "target": "src/export.ts", "s": 1 }),
        json!({ "k": "end", "s": 1, "at": AT, "ok": true }),
    ]);
    live.insert(
        9,
        (
            vec![json!({ "k": "say", "at": AT, "t": ["Waiting for your answer."] })],
            true,
        ),
    );
    State {
        work: {
            let mut work = scenario_work();
            work["limits"] = json!([
                { "provider": "claude", "plan": null, "window": "five_hour", "usedPercent": 26, "reached": false, "resetsAt": null, "observedAt": "2026-12-03T12:00:00Z" },
                { "provider": "codex", "plan": null, "window": "five_hour", "usedPercent": 12, "reached": false, "resetsAt": null, "observedAt": "2026-12-03T12:00:00Z" },
                { "provider": "gemini", "plan": null, "window": "five_hour", "usedPercent": 19, "reached": false, "resetsAt": null, "observedAt": "2026-12-03T12:00:00Z" },
                { "provider": "gemini", "plan": null, "window": "seven_day_partner", "usedPercent": 0, "reached": false, "resetsAt": null, "observedAt": "2026-12-03T12:00:00Z" }
            ]);
            work
        },
        agents: fixture("agents.json"),
        lead_chat: scenario_lead_chat(),
        steps,
        diffs,
        diff_files,
        contexts,
        context_delay_ms: 0,
        live,
        sub,
        contract: contract_digest(),
        acts: Vec::new(),
        refuse_acts: None,
        refuse_models: None,
        agent_checks: 0,
        models: fixture("models.json"),
        refuse_complete: None,
        notes_saved: Vec::new(),
        approvals: HashMap::new(),
        nonces: Vec::new(),
        session_ended: false,
        redeemed: false,
        reads: HashMap::new(),
        terms: Vec::new(),
        term_screen: vec![b"\x1b[1mbuild #2\x1b[0m ready in its worktree\r\n$ ".to_vec()],
        term_stream: Vec::new(),
        term_stream_gap_us: 0,
        term_stream_repeat: 1,
        term_stream_rate: 0,
        term_stream_stop: false,
        term_stream_end: Vec::new(),
        term_stream_bytes: 0,
        term_stream_started: None,
        term_stream_ended: None,
        term_bytes_sent: 0,
        term_echo: true,
        term_full_screen: false,
        term_frames: Vec::new(),
        term_input_at: Vec::new(),
        term_redraw_at: Vec::new(),
        term_attaches: 0,
        term_refusals: Vec::new(),
        threads: None,
        thread_next: None,
        thread_windows: HashMap::new(),
        live_fleet: json!({
            "version": 1,
            "tiles": [
                {
                    "runId": LIVE_RUN,
                    "taskId": "t-live",
                    "title": "Upgrade the test runner",
                    "project": "shop",
                    "role": "builder",
                    "provider": "claude",
                    "model": "sonnet",
                    "state": "working",
                    "now": "Running vitest",
                    "subagentCount": 1,
                    "changedFiles": 3,
                    "insertions": 42,
                    "deletions": 8,
                    "startedAt": AT,
                    "coordinator": "gemini",
                    "relayChain": ["neon", "claude"]
                }
            ]
        }),
        handoff_previews: HashMap::new(),
        handoff_relay_chains: HashMap::new(),
        direct_chats: fixture("direct-chats-list.json"),
        lead_provider: None,
        legacy_lead_provider_only: false,
        take_back_unsupported: false,
        take_back_text: "Wait, run clippy first".into(),
        directions_unsupported: false,
        directions: vec![json!({
            "id": "dir_1",
            "scope": "global",
            "text": "Always keep themes amber-free.",
            "enabled": true,
            "source": "user",
            "createdAt": AT,
            "updatedAt": AT
        })],
        json_posts: Vec::new(),
    }
}

/// The thread fixture's id (test/fixtures/engine-api/live-session-window-thread.json).
pub const THREAD: &str = "5b1e0c9a7d3f42e8a6c1b0d9e8f7a6b5";

/// The scenario with Flexible on: the threads list and the thread's window, from the contract's fixtures.
pub fn scenario_with_threads() -> State {
    let mut state = scenario();
    state.threads = Some(fixture("live-threads.json"));
    state
        .thread_windows
        .insert(THREAD.into(), fixture("live-session-window-thread.json"));
    state
}

/// Default central Lead chat for the fake scenario: links into `t-done` (diff) and `t-live`.
pub fn scenario_lead_chat() -> Value {
    let mut c = fixture("lead-chat.json");
    c["messages"][1]["cards"][0]["card"]["buttons"][0]["path"] = json!("/t/t-done/diff");
    c["messages"][1]["cards"][0]["links"][0] = json!({
        "label": "Inspect CSV export diff",
        "href": "/t/t-done/diff",
        "task": "t-done",
        "tab": "diff"
    });
    c
}

/// A sent-back revision of t-done (t-done-v2), planned with the terms kept and waiting for its approval: t-done's steps
/// say so (the contract's sent-back fixture) and its card offers the terms.
pub fn revision_waiting(st: &mut State) {
    let mut steps = fixture("step-cards-sent-back.json");
    steps["task"]["id"] = json!("t-done-v2");
    steps["task"]["root"] = json!("t-done");
    steps["task"]["title"] = json!("Add CSV export");
    steps["room"] = json!("task:t-done");
    let key = steps["cards"][1]["terms"]["key"].clone();
    st.steps.insert("t-done".into(), steps);
    let mut card = fixture("approval-card.json");
    card["task"] = json!("t-done-v2");
    card["key"] = key;
    st.approvals.insert("t-done".into(), card);
}

/// The revision approved: its Approval step done and its build next (the console requeues it for a builder).
pub(super) fn approved(st: &mut State) {
    st.approvals.remove("t-done");
    if let Some(steps) = st.steps.get_mut("t-done") {
        for card in steps["cards"].as_array_mut().unwrap().iter_mut() {
            match card["key"].as_str().unwrap() {
                "approve" => {
                    card["state"] = json!("done");
                    card["mark"] = json!("done");
                    card["needsYou"] = json!(false);
                    card["sentence"] = json!("Approved by you");
                    card.as_object_mut().unwrap().remove("terms");
                }
                "build" => {
                    card["state"] = json!("current");
                    card["mark"] = json!("wait");
                    card["sentence"] = json!("Waiting to start");
                }
                _ => {}
            }
        }
        steps["headline"] = json!("Queued");
        steps["approval"] = json!({ "by": "alex", "you": true, "automatic": false });
    }
}
