use super::*;

pub(super) fn router(shared: Shared) -> Router {
    Router::new()
        .route("/login/once", post(redeem))
        .route("/engine/hello", get(hello))
        .route("/work/rows", get(work))
        .route("/engine/agents", get(agents))
        .route("/engine/models", get(models))
        .route("/engine/chat", get(lead_chat))
        .route("/t/{task}/steps", get(steps))
        .route("/t/{task}/approval", get(approval))
        .route("/t/{task}/diff", get(diff))
        .route("/agents/live/run/{run}", get(live_window))
        .route("/agents/live/threads", get(threads))
        .route("/agents/live/thread/{thread}", get(thread_window))
        .route("/live", get(live_stream))
        .route("/term/state", get(term_state))
        .route("/term/{id}/socket", get(term_ws::term_socket))
        .fallback(post(acts::act))
        .with_state(shared)
}

async fn serve_state_json(
    s: &Shared,
    headers: &HeaderMap,
    path: &str,
    pick: fn(&State) -> &Value,
) -> Response {
    if let Err(r) = admitted(s, headers, path) {
        return r;
    }
    json_answer(200, pick(&s.state.lock().unwrap()).clone())
}

async fn work(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/work/rows", |st| &st.work).await
}

async fn models(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/engine/models", |st| &st.models).await
}

async fn agents(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/engine/agents", |st| &st.agents).await
}

async fn lead_chat(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/engine/chat", |st| &st.lead_chat).await
}

async fn redeem(AxState(s): AxState<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    let mut st = s.state.lock().unwrap();
    let code = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| v["code"].as_str().map(str::to_owned));
    if st.redeemed || code.as_deref() != Some(CODE) {
        return json_answer(410, json!({ "error": "used" }));
    }
    st.redeemed = true;
    if headers.get("origin").is_some()
        || headers
            .get("x-toolroll-client")
            .and_then(|v| v.to_str().ok())
            != Some("terminal")
    {
        return json_answer(403, json!({ "error": "browser" }));
    }
    let mut r = fixture("link-redemption.json");
    r["cookie"] = json!({ "name": COOKIE, "value": SESSION });
    r["csrf"] = json!(CSRF);
    r["key"] = json!(KEY);
    json_answer(200, r)
}

async fn hello(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    if let Err(r) = admitted(&s, &headers, "/engine/hello") {
        return r;
    }
    let mut h = fixture("hello.json");
    h["contract"] = json!(s.state.lock().unwrap().contract.clone());
    json_answer(200, h)
}

async fn steps(
    AxState(s): AxState<Shared>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, &format!("/t/{task}/steps")) {
        return r;
    }
    let found = s.state.lock().unwrap().steps.get(&task).cloned();
    match found {
        Some(v) => json_answer(200, v),
        None => json_answer(404, json!({ "error": "task" })),
    }
}

/// GET /t/<task>/approval: the card for the approval waiting there, a fresh nonce minted for its digest each read (the
/// console mints one each time the form is read); with nothing waiting, the card's problem.
async fn approval(
    AxState(s): AxState<Shared>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, &format!("/t/{task}/approval")) {
        return r;
    }
    // As the console (mutation-key.ts terminalKeyed): this read mints, so only the terminal's own key makes it.
    if headers.get("x-toolroll-key").and_then(|v| v.to_str().ok()) != Some(KEY) {
        return json_answer(403, json!({ "error": "key" }));
    }
    let mut st = s.state.lock().unwrap();
    let Some(mut card) = st.approvals.get(&task).cloned() else {
        return json_answer(
            200,
            json!({ "version": 1, "task": task, "key": null, "digest": null, "nonce": null, "terms": [], "problem": "Nothing on this task is waiting for your approval." }),
        );
    };
    if card["nonce"].is_string() {
        let nonce = format!("{:032x}", st.nonces.len() as u128 + 0x5eed);
        card["nonce"] = json!(nonce);
        let (id, digest) = (
            card["task"].as_str().unwrap_or("").to_string(),
            card["digest"].as_str().unwrap_or("").to_string(),
        );
        st.nonces.push((id, digest, nonce, false));
    }
    json_answer(200, card)
}

async fn diff(
    AxState(s): AxState<Shared>,
    Path(task): Path<String>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, &format!("/t/{task}/diff")) {
        return r;
    }
    if let (Some(file), Some(from), Some(count)) = (q.get("file"), q.get("from"), q.get("count")) {
        let delay = s.state.lock().unwrap().context_delay_ms;
        if delay > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
        let st = s.state.lock().unwrap();
        let (Ok(from), Ok(count), Ok(file_n)) = (
            from.parse::<i64>(),
            count.parse::<i64>(),
            file.parse::<i64>(),
        ) else {
            return json_answer(400, json!({ "error": "request" }));
        };
        if from < 1 || !(1..=100).contains(&count) {
            return json_answer(400, json!({ "error": "request" }));
        }
        let Some(lines) = st.contexts.get(&format!("{task}:{file}")) else {
            return json_answer(404, json!({ "error": "file" }));
        };
        let run = q
            .get("run")
            .and_then(|r| r.parse::<i64>().ok())
            .unwrap_or(0);
        let shown: Vec<Value> = lines
            .iter()
            .enumerate()
            .skip((from - 1) as usize)
            .take(count as usize)
            .map(|(i, t)| json!({ "newLine": i as i64 + 1, "text": t }))
            .collect();
        return json_answer(
            200,
            json!({ "version": 1, "task": task, "run": run, "file": file_n, "from": from, "lines": shown,
                "lineCount": lines.len(), "problem": null }),
        );
    }
    let st = s.state.lock().unwrap();
    if let Some(file) = q.get("file") {
        return match st.diff_files.get(&format!("{task}:{file}")) {
            Some(v) => json_answer(200, v.clone()),
            None => json_answer(404, json!({ "error": "file" })),
        };
    }
    match st.diffs.get(&task) {
        Some(v) => json_answer(200, v.clone()),
        None => {
            let mut none = fixture("result-diff-no-result.json");
            none["task"] = json!(task);
            json_answer(200, none)
        }
    }
}

async fn live_window(
    AxState(s): AxState<Shared>,
    Path(run): Path<i64>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, &format!("/agents/live/run/{run}")) {
        return r;
    }
    let st = s.state.lock().unwrap();
    let file = q.get("file").cloned().unwrap_or_else(|| "main".into());
    let missing = |live: bool| json!({ "version": 1, "session": { "kind": "run", "id": run, "task": null }, "room": format!("agent:{run}"), "live": live, "file": file, "window": { "ok": false, "reason": "missing" } });
    let (records, live) = match (file.as_str(), st.live.get(&run)) {
        ("main", Some((r, live))) => (r.clone(), *live),
        ("sub", Some((_, live))) => match st.sub.get(&run) {
            Some(r) => (r.clone(), *live),
            None => return json_answer(200, missing(*live)),
        },
        _ => return json_answer(404, json!({ "error": "run" })),
    };
    let from: usize = q
        .get("cursor")
        .and_then(|c| c.strip_prefix('c'))
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
        .min(records.len());
    let to = (from + 500).min(records.len());
    json_answer(
        200,
        json!({ "version": 1, "session": { "kind": "run", "id": run, "task": null }, "room": format!("agent:{run}"), "live": live, "file": file,
        "window": { "ok": true, "records": records[from..to], "cursor": format!("c{to}"), "restarted": false, "earlier": false, "quarantined": 0, "skipped": 0, "more": to < records.len() } }),
    )
}

async fn threads(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    if let Err(r) = admitted(&s, &headers, "/agents/live/threads") {
        return r;
    }
    match s.state.lock().unwrap().threads.clone() {
        Some(list) => json_answer(200, list),
        None => json_answer(404, json!({ "error": "not-available" })),
    }
}

async fn thread_window(
    AxState(s): AxState<Shared>,
    Path(thread): Path<String>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, &format!("/agents/live/thread/{thread}")) {
        return r;
    }
    let st = s.state.lock().unwrap();
    if st.threads.is_none() {
        return json_answer(404, json!({ "error": "not-available" }));
    }
    match st.thread_windows.get(&thread) {
        Some(window) => json_answer(200, window.clone()),
        None => json_answer(404, json!({ "error": "thread" })),
    }
}

async fn live_stream(
    AxState(s): AxState<Shared>,
    Query(q): Query<Vec<(String, String)>>,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, "/live") {
        return r;
    }
    let rooms: Vec<String> = q
        .into_iter()
        .filter(|(k, _)| k == "room")
        .map(|(_, v)| v)
        .collect();
    let rx = s.changes.subscribe();
    let hello = futures_util::stream::once(async {
        Ok::<Bytes, Infallible>(Bytes::from("event: hello\ndata: {\"tick\":15000}\n\n"))
    });
    let changes = tokio_stream::wrappers::BroadcastStream::new(rx).filter_map(move |msg| {
        let rooms = rooms.clone();
        async move {
            match msg.ok()? {
                LiveMsg::Change(room) => rooms.contains(&room).then(|| {
                    Ok::<Bytes, Infallible>(Bytes::from(format!(
                        "event: change\ndata: {{\"room\":{}}}\n\n",
                        json!(room)
                    )))
                }),
                LiveMsg::Turn { room, payload } => rooms.contains(&room).then(|| {
                    Ok::<Bytes, Infallible>(Bytes::from(format!(
                        "event: turn\ndata: {payload}\n\n"
                    )))
                }),
            }
        }
    });
    (
        StatusCode::OK,
        [
            ("content-type", "text/event-stream"),
            ("cache-control", "no-store"),
        ],
        Body::from_stream(hello.chain(changes)),
    )
        .into_response()
}

async fn term_state(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    if let Err(r) = admitted(&s, &headers, "/term/state") {
        return r;
    }
    let mut state = fixture("term-state.json");
    state["sessions"] = json!(s.state.lock().unwrap().terms.clone());
    json_answer(200, state)
}
