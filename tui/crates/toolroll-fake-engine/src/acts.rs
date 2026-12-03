use super::*;

fn act_refusal(status: u16, words: &str) -> Response {
    json_answer(status, json!({ "outcome": "refused", "words": words }))
}

fn ok_err(status: u16, words: &str) -> Response {
    json_answer(status, json!({ "ok": false, "error": words }))
}

fn ok_said(status: u16, words: &str) -> Response {
    json_answer(status, json!({ "ok": false, "said": words }))
}

pub(super) async fn act(
    AxState(s): AxState<Shared>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = uri.path().to_string();
    let fields: Vec<(String, String)> = url_decode_form(&String::from_utf8_lossy(&body));
    let mut st = s.state.lock().unwrap();
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
    };
    let record = Act {
        path: path.clone(),
        keyed: header("x-toolroll-key").as_deref() == Some(KEY),
        csrf_ok: fields.iter().any(|(k, v)| k == "csrf" && v == CSRF),
        cookie_ok: cookie_ok(&headers),
        in_place: header("x-toolroll-act").as_deref() == Some("in-place")
            && header("x-toolroll-client").as_deref() == Some("terminal"),
        fields: fields.into_iter().filter(|(k, _)| k != "csrf").collect(),
    };
    let ok = record.keyed && record.csrf_ok && record.cookie_ok;
    st.acts.push(record);
    if st.session_ended {
        return json_answer(401, json!({ "error": "session" }));
    }
    if !ok {
        return act_refusal(403, "This tab isn't connected to Toolroll.");
    }
    if let Some((status, words)) = st.refuse_acts.clone() {
        return act_refusal(status, &words);
    }
    if path.ends_with("/complete") {
        if let Some((status, words)) = st.refuse_complete.clone() {
            return act_refusal(status, &words);
        }
    }
    // Legacy Lead provider switch form (POST /settings/lead/on).
    if path == "/settings/lead/on" {
        let agent = st
            .acts
            .last()
            .and_then(|a| a.field("agent"))
            .unwrap_or("")
            .to_string();
        if agent.is_empty() {
            return (
                StatusCode::SEE_OTHER,
                [("location", "/settings/lead?problem=Choose+an+agent.")],
            )
                .into_response();
        }
        st.lead_provider = Some((agent, None));
        return (StatusCode::SEE_OTHER, [("location", "/chat")]).into_response();
    }
    // Filing answers with the new task's page, as the console does (a small task's Build too).
    if path == "/tasks/add" || path == "/tasks/fast" {
        return (StatusCode::SEE_OTHER, [("location", "/t/t-new")]).into_response();
    }
    // Central Lead chat send (POST /chat): records the operator message and notifies room `chat`.
    if path == "/chat" {
        let msg = st
            .acts
            .last()
            .and_then(|a| a.field("message"))
            .unwrap_or("")
            .trim()
            .to_string();
        if msg.is_empty() {
            return json_answer(
                400,
                json!({ "ok": false, "said": "a message is 1 to 10000 characters", "session": 7 }),
            );
        }
        let busy = st.lead_chat["busy"].as_bool().unwrap_or(false);
        let next_id = st.lead_chat["messages"]
            .as_array()
            .and_then(|a| a.iter().filter_map(|m| m["id"].as_i64()).max())
            .unwrap_or(100)
            + 1;
        if let Some(arr) = st.lead_chat["messages"].as_array_mut() {
            arr.push(json!({
                "id": next_id,
                "role": "operator",
                "text": msg,
                "activity": null,
                "createdAt": AT,
                "cards": [],
                "ask": null,
            }));
            if !busy {
                arr.push(json!({
                    "id": next_id + 1,
                    "role": "assistant",
                    "text": format!("Noted: {msg}. Checking the workspace now."),
                    "activity": "read tasks (1s)",
                    "createdAt": AT,
                    "cards": [],
                    "ask": null,
                }));
            }
        }
        if busy {
            if let Some(q) = st.lead_chat["queued"].as_array_mut() {
                q.push(json!({
                    "id": next_id,
                    "text": msg,
                    "status": "queued",
                    "detail": "Waiting for your earlier messages…",
                }));
            }
        }
        let session = st.lead_chat["session"].as_i64().unwrap_or(7);
        let _ = s.changes.send(LiveMsg::Change("chat".into()));
        return json_answer(
            202,
            json!({ "ok": true, "queued": busy, "session": session, "task": "", "request": st.acts.last().and_then(|a| a.field("request")).unwrap_or("") }),
        );
    }
    // Central Lead proposal confirm/dismiss (POST /chat/proposal/<id>/(confirm|dismiss)).
    if let Some(rest) = path.strip_prefix("/chat/proposal/") {
        if let Some((id_str, op)) = rest.split_once('/') {
            if let (Ok(id), true) = (id_str.parse::<i64>(), op == "confirm" || op == "dismiss") {
                let confirm_yes = st.acts.last().and_then(|a| a.field("confirm")) == Some("yes");
                let mut found = false;
                let mut refused: Option<String> = None;
                let mut filed_task: Option<String> = None;
                if let Some(msgs) = st.lead_chat["messages"].as_array_mut() {
                    for m in msgs.iter_mut() {
                        if let Some(cards) = m["cards"].as_array_mut() {
                            for card in cards.iter_mut() {
                                if card["id"].as_i64() == Some(id) {
                                    found = true;
                                    if card["state"].as_str() != Some("pending") {
                                        refused = Some("That card was already acted on.".into());
                                        break;
                                    }
                                    if op == "confirm" {
                                        let irrev = card["primary"]["irreversible"]
                                            .as_bool()
                                            .unwrap_or(false);
                                        if irrev && !confirm_yes {
                                            refused = Some(
                                                "Confirm that you understand this cannot be undone."
                                                    .into(),
                                            );
                                            break;
                                        }
                                        card["state"] = json!("confirmed");
                                        card["primary"] = Value::Null;
                                        card["dismissable"] = json!(false);
                                        if card["kind"].as_str() == Some("task") {
                                            filed_task = Some("t-new".into());
                                            card["said"] = json!("Filed task t-new.");
                                            card["links"] = json!([{
                                                "label": "Open the new task",
                                                "href": "/t/t-new",
                                                "task": "t-new",
                                                "tab": null
                                            }]);
                                        } else {
                                            card["said"] = json!("Confirmed.");
                                        }
                                    } else {
                                        card["state"] = json!("dismissed");
                                        card["primary"] = Value::Null;
                                        card["dismissable"] = json!(false);
                                        card["note"] = json!("Dismissed.");
                                    }
                                }
                            }
                        }
                    }
                }
                if !found {
                    return ok_said(404, "Proposal not found.");
                }
                if let Some(words) = refused {
                    return ok_said(409, &words);
                }
                // Recompute pendingProposals count.
                let pending_count = st.lead_chat["messages"]
                    .as_array()
                    .map(|msgs| {
                        msgs.iter()
                            .flat_map(|m| m["cards"].as_array().into_iter().flatten())
                            .filter(|c| {
                                !c["data"].as_bool().unwrap_or(false)
                                    && c["state"].as_str() == Some("pending")
                                    && c["primary"]["kind"].as_str() == Some("confirm")
                            })
                            .count() as i64
                    })
                    .unwrap_or(0);
                st.lead_chat["pendingProposals"] = json!(pending_count);
                let _ = s.changes.send(LiveMsg::Change("chat".into()));
                let said = if op == "dismiss" {
                    "Dismissed."
                } else if filed_task.is_some() {
                    "Filed task t-new."
                } else {
                    "Confirmed."
                };
                return json_answer(
                    200,
                    json!({ "ok": true, "said": said, "taskId": filed_task }),
                );
            }
        }
    }
    // Remove queued Lead message (POST /chat/queued/<id>/remove).
    if let Some(rest) = path.strip_prefix("/chat/queued/") {
        if let Some(id_str) = rest.strip_suffix("/remove") {
            if let Ok(id) = id_str.parse::<i64>() {
                if let Some(q) = st.lead_chat["queued"].as_array_mut() {
                    let before = q.len();
                    q.retain(|item| item["id"].as_i64() != Some(id));
                    if q.len() != before {
                        let _ = s.changes.send(LiveMsg::Change("chat".into()));
                        return json_answer(
                            200,
                            json!({ "ok": true, "said": "Removed. It won't be sent." }),
                        );
                    }
                }
                return ok_said(404, "That message isn't waiting.");
            }
        }
    }
    // The Agents screen: looking again answers the agents read; an agent's own sign-in or install starts a terminal
    // (an install only with the exact command confirmed); a models save answers as Settings does, with a redirect.
    if path == "/engine/agents/check" {
        st.agent_checks += 1;
        return json_answer(200, st.agents.clone());
    }
    if let Some(kind) = path.strip_prefix("/term/agent/") {
        let last = st.acts.last().cloned().unwrap();
        let agent = last.field("agent").unwrap_or("").to_string();
        let row = st.agents["agents"]
            .as_array()
            .and_then(|a| a.iter().find(|r| r["id"] == json!(agent)).cloned());
        let Some(row) = row else {
            return ok_err(400, "Choose an agent Toolroll supports.");
        };
        if kind == "install" && last.field("confirm") != row["setup"]["install"].as_str() {
            return ok_err(409, "Confirm the exact install command first.");
        }
        st.terms.retain(|t| t["id"] != json!(TERM_ID));
        return json_answer(200, json!({ "ok": true, "id": TERM_ID }));
    }
    if path == "/settings/models/agent" {
        if let Some(words) = st.refuse_models.clone() {
            let to = format!("/settings/models?problem={}", words.replace(' ', "+"));
            return (StatusCode::SEE_OTHER, [("location", to)]).into_response();
        }
        let last = st.acts.last().unwrap();
        if last.field("digest") != st.models["digest"].as_str() {
            return (
                StatusCode::SEE_OTHER,
                [(
                    "location",
                    "/settings/models?problem=Models+changed.+Choose+again.",
                )],
            )
                .into_response();
        }
        let mut next = st.models.clone();
        for role in next["roles"].as_array_mut().unwrap() {
            let key = role["key"].as_str().unwrap();
            if let Some(value) = last.field(key) {
                if key == "review" && value == "clear" {
                    role["current"] = json!("");
                    role["words"] = json!("Follows the planner");
                } else if key.starts_with("build-") && value == "clear" {
                    role["current"] = json!("");
                    role["words"] = json!("Uses the routine one");
                } else {
                    let choice = role["choices"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .flat_map(|group| {
                            group["models"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .map(move |model| (group, model))
                        })
                        .find(|(group, model)| {
                            value.split_once('|')
                                == group["provider"].as_str().zip(model["value"].as_str())
                        });
                    let Some((group, model)) = choice else {
                        return (
                            StatusCode::SEE_OTHER,
                            [(
                                "location",
                                "/settings/models?problem=Choose+a+listed+model.",
                            )],
                        )
                            .into_response();
                    };
                    let words = format!(
                        "{} · {}",
                        group["label"].as_str().unwrap(),
                        model["label"].as_str().unwrap()
                    );
                    role["current"] = json!(value);
                    role["words"] = json!(words);
                }
            }
        }
        if let Some((provider, _)) = last.field("build").and_then(|v| v.split_once('|')) {
            next["defaultAgent"] = json!(provider);
        }
        next["digest"] = json!(format!("{:064x}", st.acts.len()));
        st.models = next;
        return (
            StatusCode::SEE_OTHER,
            [("location", "/settings/models?said=Models+saved.")],
        )
            .into_response();
    }
    if path == "/term/start" {
        // A take-over names its task and build only (the console finds the project and commit in its records).
        let last = st.acts.last().cloned().unwrap();
        if last.field("repo").is_some() || last.field("password").is_some() {
            return ok_err(400, "Name the task and its build.");
        }
        let (task, run) = (
            last.field("task").unwrap_or(""),
            last.field("run").and_then(|r| r.parse::<i64>().ok()),
        );
        if task != "t-done" || run != Some(RESULT_RUN) {
            return ok_err(404, "This build has no saved result yet. Wait for it to finish (or stop it), then open the build shell.");
        }
        let session = term_session(task, RESULT_RUN);
        st.terms.retain(|t| t["id"] != json!(TERM_ID));
        st.terms.push(session);
        return json_answer(200, json!({ "ok": true, "id": TERM_ID }));
    }
    if let Some(task) = path
        .strip_prefix("/t/")
        .and_then(|p| p.strip_suffix("/approve"))
    {
        // As the console's approval: the nonce minted for this person, this task and this digest, spent at once;
        // then the digest as the form showed it, still the approval waiting; never a password from a terminal here.
        let last = st.acts.last().cloned().unwrap();
        let (digest, nonce) = (
            last.field("digest").unwrap_or("").to_string(),
            last.field("nonce").unwrap_or("").to_string(),
        );
        let minted = st
            .nonces
            .iter_mut()
            .find(|(t, d, n, spent)| t == task && *d == digest && *n == nonce && !spent);
        let Some(minted) = minted else {
            return act_refusal(409, "that approval form is stale — read it again");
        };
        minted.3 = true;
        let waiting = st
            .approvals
            .get("t-done")
            .is_some_and(|c| c["task"] == json!(task) && c["digest"] == json!(digest));
        if !waiting || last.field("token") != Some("") {
            return act_refusal(409, "the scope or plan changed while this form was open — read the latest version and approve again");
        }
        approved(&mut st);
        return json_answer(200, json!({ "outcome": "approved", "words": "Approved." }));
    }
    if path.ends_with("/complete") {
        return json_answer(
            200,
            json!({ "outcome": "done", "words": "Accepted. The task is complete." }),
        );
    }
    if path.starts_with("/agents/live/thread") {
        if st.threads.is_none() {
            return act_refusal(404, "Interactive agent threads are off: Settings → General, or `toolroll config set flexible on`.");
        }
        if path.ends_with("/answer") {
            return json_answer(
                200,
                json!({ "outcome": "done", "words": "Sent to the agent." }),
            );
        }
        if path == "/agents/live/thread" {
            if let Some(next) = st.thread_next.clone() {
                let words = match next.as_str() {
                    "sign-in" => "Threads use your own Claude sign-in. Run `claude setup-token`, then `toolroll config set flexible-sign-in`, or add it in Settings → General. Nothing was started.",
                    _ => "This project isn't set up for threads yet. Nothing was started.",
                };
                return json_answer(
                    409,
                    json!({ "outcome": "refused", "words": words, "next": next }),
                );
            }
            // A new thread: without a key, its terms card (as the console makes it); with the card's key, started; with
            // any other key, refused as stale.
            let terms = st
                .acts
                .last()
                .and_then(|a| a.field("terms"))
                .map(str::to_string);
            return match terms.as_deref() {
                None | Some("") => json_answer(
                    200,
                    json!({ "outcome": "thread-terms", "key": START_KEY, "lines": start_card_lines() }),
                ),
                Some(START_KEY) => json_answer(
                    200,
                    json!({ "outcome": "done", "words": "The thread started.", "thread": THREAD }),
                ),
                Some(_) => act_refusal(409, "The terms changed since they were shown. Read them again before starting. Nothing was started."),
            };
        }
    }
    if path.ends_with("/comment") {
        let last = st.acts.last().cloned().unwrap();
        let (request, note) = (
            last.field("request").unwrap_or("").to_string(),
            last.field("note").unwrap_or("").to_string(),
        );
        let revise = last.field("intent") == Some("revise");
        match st.notes_saved.iter().find(|(r, _, _)| *r == request) {
            Some((_, earlier, _)) if *earlier != note => {
                return act_refusal(
                    409,
                    "This request identity already recorded a different note.",
                );
            }
            Some(_) => {}
            None => st.notes_saved.push((request, note, revise)),
        }
    }
    if path.ends_with("/comment") && record_intent(&st) != Some("revise") {
        // A saved note (no intent): the real console lands back on the result (303).
        return (
            StatusCode::SEE_OTHER,
            [("location", "/r/2?noted=1#request-changes")],
        )
            .into_response();
    }
    if path.ends_with("/comment") {
        revision_waiting(&mut st);
        return json_answer(
            200,
            json!({ "outcome": "done", "words": "Sent back. The revision is filed." }),
        );
    }
    (StatusCode::SEE_OTHER, [("location", "/t/x#task-control")]).into_response()
}

fn record_intent(st: &State) -> Option<&str> {
    st.acts.last().and_then(|a| a.field("intent"))
}

pub(super) fn url_decode_form(body: &str) -> Vec<(String, String)> {
    body.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (decode(k), decode(v))
        })
        .collect()
}

fn decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            match std::str::from_utf8(&bytes[i + 1..i + 3])
                .ok()
                .and_then(|h| u8::from_str_radix(h, 16).ok())
            {
                Some(b) => {
                    out.push(b);
                    i += 2;
                }
                None => out.push(b'%'),
            }
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
