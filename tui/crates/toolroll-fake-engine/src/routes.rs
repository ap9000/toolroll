use super::*;

pub(super) fn router(shared: Shared) -> Router {
    Router::new()
        .route("/login/once", post(redeem))
        .route("/engine/hello", get(hello))
        .route("/work/rows", get(work))
        .route("/engine/agents", get(agents))
        .route("/engine/models", get(models))
        .route("/engine/chat", get(lead_chat))
        .route("/engine/chat/take-back", post(chat_take_back))
        .route("/chat/take-back", post(chat_take_back))
        .route(
            "/engine/directions",
            get(directions_list).post(directions_add),
        )
        .route("/api/directions", get(directions_list).post(directions_add))
        .route("/engine/lead/provider", post(lead_provider))
        .route("/engine/tasks/{task}/handoff-preview", get(handoff_preview))
        .route("/engine/tasks/{task}/handoff", post(task_handoff))
        .route(
            "/engine/direct-chats",
            get(direct_chats).post(direct_chat_start),
        )
        .route(
            "/engine/direct-chats/{id}/handoff",
            post(direct_chat_handoff),
        )
        .route("/t/{task}/steps", get(steps))
        .route("/t/{task}/approval", get(approval))
        .route("/t/{task}/diff", get(diff))
        .route("/agents/live", get(live_fleet))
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

async fn live_fleet(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/agents/live", |st| &st.live_fleet).await
}

async fn direct_chats(AxState(s): AxState<Shared>, headers: HeaderMap) -> Response {
    serve_state_json(&s, &headers, "/engine/direct-chats", |st| &st.direct_chats).await
}

/// The keyed-JSON check every engine POST makes: 401 once the session ended, 403 without cookie, key and CSRF.
#[allow(clippy::result_large_err)]
fn check_json_post_auth(s: &Shared, headers: &HeaderMap, path: &str) -> Result<(), Response> {
    let mut st = s.state.lock().unwrap();
    st.bump(path);
    if st.session_ended {
        return Err(json_answer(401, json!({ "error": "session" })));
    }
    let keyed = headers.get("x-toolroll-key").and_then(|v| v.to_str().ok()) == Some(KEY);
    let csrf_ok = headers.get("x-csrf-token").and_then(|v| v.to_str().ok()) == Some(CSRF);
    if !cookie_ok(headers) || !keyed || !csrf_ok {
        return Err(json_answer(
            403,
            json!({ "ok": false, "error": "This tab isn't connected to Toolroll." }),
        ));
    }
    Ok(())
}

async fn lead_provider(AxState(s): AxState<Shared>, headers: HeaderMap, body: Bytes) -> Response {
    if let Err(r) = check_json_post_auth(&s, &headers, "/engine/lead/provider") {
        return r;
    }
    let mut st = s.state.lock().unwrap();
    if st.legacy_lead_provider_only {
        return json_answer(404, json!({ "error": "not-found" }));
    }
    let Ok(v) = serde_json::from_slice::<Value>(&body) else {
        return json_answer(400, json!({ "ok": false, "error": "Invalid JSON body." }));
    };
    let provider = v["provider"].as_str().unwrap_or("").trim().to_string();
    if provider.is_empty() {
        return json_answer(400, json!({ "ok": false, "error": "Choose a provider." }));
    }
    let model = v["model"].as_str().map(str::to_string);
    st.json_posts
        .push(("/engine/lead/provider".into(), v.clone()));
    st.lead_provider = Some((provider.clone(), model.clone()));
    let label = match provider.as_str() {
        "gemini" => "Lead · Gemini 4 Neon".to_string(),
        "claude" => "Lead · Claude".to_string(),
        "codex" => "Lead · Codex".to_string(),
        "grok" => "Lead · Grok".to_string(),
        other => format!("Lead · {other}"),
    };
    st.lead_chat["leadName"] = json!(label);
    let _ = s.changes.send(LiveMsg::Change("chat".into()));
    json_answer(
        200,
        json!({
            "ok": true,
            "provider": provider,
            "model": model,
            "leadName": label,
            "message": format!("Coordinator switched to {label}.")
        }),
    )
}

async fn handoff_preview(
    AxState(s): AxState<Shared>,
    Path(task): Path<String>,
    headers: HeaderMap,
) -> Response {
    let path = format!("/engine/tasks/{task}/handoff-preview");
    if let Err(r) = admitted(&s, &headers, &path) {
        return r;
    }
    let st = s.state.lock().unwrap();
    if let Some(preview) = st.handoff_previews.get(&task) {
        return json_answer(200, preview.clone());
    }
    if !st.steps.contains_key(&task) {
        return json_answer(404, json!({ "error": "task" }));
    }
    let from_agent = st
        .steps
        .get(&task)
        .and_then(|s| s["cards"].as_array())
        .and_then(|cards| cards.iter().find(|c| c["key"] == "build"))
        .and_then(|c| c["agent"]["provider"].as_str())
        .unwrap_or("claude")
        .to_string();
    let relay_chain = st
        .handoff_relay_chains
        .get(&task)
        .cloned()
        .unwrap_or_else(|| vec!["neon".into(), from_agent.clone()]);
    let ready_agents: Vec<Value> = st.agents["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["ready"] == true || a["state"] == "signed-in")
        .map(|a| {
            json!({
                "id": a["id"],
                "name": a["name"],
                "model": Value::Null,
            })
        })
        .collect();
    json_answer(
        200,
        json!({
            "taskId": task,
            "fromAgent": from_agent,
            "branch": format!("toolroll/{task}"),
            "changedFiles": 3,
            "insertions": 42,
            "deletions": 8,
            "checkStatus": "passed",
            "relayChain": relay_chain,
            "readyAgents": ready_agents,
        }),
    )
}

async fn task_handoff(
    AxState(s): AxState<Shared>,
    Path(task): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/engine/tasks/{task}/handoff");
    if let Err(r) = check_json_post_auth(&s, &headers, &path) {
        return r;
    }
    let Ok(v) = serde_json::from_slice::<Value>(&body) else {
        return json_answer(400, json!({ "ok": false, "error": "Invalid JSON body." }));
    };
    let to_agent = v["toAgent"].as_str().unwrap_or("").trim().to_string();
    if to_agent.is_empty() {
        return json_answer(
            400,
            json!({ "ok": false, "error": "Choose a target agent." }),
        );
    }
    let mut st = s.state.lock().unwrap();
    st.json_posts.push((path, v));
    let from_agent = st
        .steps
        .get(&task)
        .and_then(|s| s["cards"].as_array())
        .and_then(|cards| cards.iter().find(|c| c["key"] == "build"))
        .and_then(|c| c["agent"]["provider"].as_str())
        .unwrap_or("claude")
        .to_string();
    let chain = st
        .handoff_relay_chains
        .entry(task.clone())
        .or_insert_with(|| vec!["neon".into(), from_agent.clone()]);
    if chain.last().map(|s| s.as_str()) != Some(to_agent.as_str()) {
        chain.push(to_agent.clone());
    }
    let relay_chain = chain.clone();
    json_answer(
        200,
        json!({
            "ok": true,
            "taskId": task,
            "fromAgent": from_agent,
            "toAgent": to_agent,
            "relayChain": relay_chain,
            "message": format!("Handed off {task} from {from_agent} to {to_agent}.")
        }),
    )
}

async fn direct_chat_handoff(
    AxState(s): AxState<Shared>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/engine/direct-chats/{id}/handoff");
    if let Err(r) = check_json_post_auth(&s, &headers, &path) {
        return r;
    }
    let Ok(v) = serde_json::from_slice::<Value>(&body) else {
        return json_answer(400, json!({ "ok": false, "error": "Invalid JSON body." }));
    };
    let to_agent = v["toAgent"].as_str().unwrap_or("").trim().to_string();
    if to_agent.is_empty() {
        return json_answer(
            400,
            json!({ "ok": false, "error": "Choose a target agent." }),
        );
    }
    let mut st = s.state.lock().unwrap();
    st.json_posts.push((path, v));
    let from_agent = "claude".to_string();
    let chain = st
        .handoff_relay_chains
        .entry(id.clone())
        .or_insert_with(|| vec![from_agent.clone()]);
    if chain.last().map(|s| s.as_str()) != Some(to_agent.as_str()) {
        chain.push(to_agent.clone());
    }
    let relay_chain = chain.clone();
    json_answer(
        200,
        json!({
            "ok": true,
            "taskId": id,
            "fromAgent": from_agent,
            "toAgent": to_agent,
            "relayChain": relay_chain,
            "message": format!("Handed off direct session to {to_agent}.")
        }),
    )
}

async fn direct_chat_start(
    AxState(s): AxState<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let fields = acts::url_decode_form(&String::from_utf8_lossy(&body));
    let mut st = s.state.lock().unwrap();
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let record = Act {
        path: uri.path().to_string(),
        keyed: header("x-toolroll-key").as_deref() == Some(KEY),
        csrf_ok: fields.iter().any(|(k, v)| k == "csrf" && v == CSRF),
        cookie_ok: cookie_ok(&headers),
        in_place: header("x-toolroll-act").as_deref() == Some("in-place")
            && header("x-toolroll-client").as_deref() == Some("terminal"),
        fields: fields.into_iter().filter(|(k, _)| k != "csrf").collect(),
    };
    let ok = record.keyed && record.csrf_ok && record.cookie_ok;
    let provider = record.field("provider").unwrap_or("claude").to_string();
    let prompt = record.field("prompt").unwrap_or("").trim().to_string();
    st.acts.push(record);
    if st.session_ended {
        return json_answer(401, json!({ "error": "session" }));
    }
    if !ok {
        return json_answer(
            403,
            json!({ "ok": false, "error": "This tab isn't connected to Toolroll." }),
        );
    }
    if prompt.is_empty() {
        return json_answer(400, json!({ "ok": false, "error": "Enter a prompt." }));
    }
    let thread_id = format!("dc{:030x}", st.acts.len());
    let turn_id = format!("tn{:030x}", st.acts.len());
    let room = format!("direct-chat:{thread_id}");
    if let Some(arr) = st.direct_chats["threads"].as_array_mut() {
        arr.insert(
            0,
            json!({
                "id": thread_id,
                "title": prompt,
                "project": "shop",
                "branch": format!("toolroll/chat-{}", &thread_id[..8]),
                "provider": provider,
                "modelId": provider,
                "effort": Value::Null,
                "posture": { "summary": "Isolated worktree", "detail": "Runs in a local clone.", "sandboxed": false },
                "running": true,
                "lastStatus": "running",
                "changedFilesCount": 0,
                "mainDirtyFiles": [],
                "usage": Value::Null,
                "createdAt": AT,
                "updatedAt": AT
            }),
        );
    }
    json_answer(
        200,
        json!({
            "ok": true,
            "threadId": thread_id,
            "turnId": turn_id,
            "room": room,
        }),
    )
}

async fn chat_take_back(
    AxState(s): AxState<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(r) = admitted(&s, &headers, uri.path()) {
        return r;
    }
    let payload: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let mut st = s.state.lock().unwrap();
    st.json_posts.push((uri.path().to_string(), payload));
    if st.take_back_unsupported {
        return json_answer(404, json!({ "error": "not found" }));
    }
    json_answer(
        200,
        json!({
            "ok": true,
            "messageId": 77,
            "restoredText": st.take_back_text,
        }),
    )
}

async fn directions_list(
    AxState(s): AxState<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
) -> Response {
    if let Err(r) = admitted(&s, &headers, uri.path()) {
        return r;
    }
    let st = s.state.lock().unwrap();
    if st.directions_unsupported {
        return json_answer(404, json!({ "error": "not found" }));
    }
    let mut reply = json!({ "directions": st.directions });
    if uri.query() == Some("options=1") {
        reply["scopes"] = json!(["/a/shop", "/b/shop"]);
    }
    json_answer(200, reply)
}

async fn directions_add(
    AxState(s): AxState<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Err(r) = admitted(&s, &headers, uri.path()) {
        return r;
    }
    let payload: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let mut st = s.state.lock().unwrap();
    st.json_posts
        .push((uri.path().to_string(), payload.clone()));
    if st.directions_unsupported {
        return json_answer(404, json!({ "error": "not found" }));
    }
    let text = payload["text"].as_str().unwrap_or("").trim().to_string();
    if text.is_empty() {
        return json_answer(400, json!({ "error": "Direction text is required." }));
    }
    let scope = payload["scope"].as_str().unwrap_or("global").to_string();
    let dir = json!({
        "id": format!("dir_{}", st.directions.len() + 1),
        "scope": scope,
        "text": text,
        "enabled": true,
        "source": "user",
        "createdAt": AT,
        "updatedAt": AT
    });
    st.directions.push(dir.clone());
    json_answer(201, json!({ "direction": dir }))
}
