use super::*;

/// The console's terminal socket, as strict as the real one: the session's cookie, exactly this console's own Origin,
/// the mutation key offered as a subprotocol, no Authorization, and a terminal this session has.
pub(super) async fn term_socket(
    AxState(s): AxState<Shared>,
    Path(id): Path<String>,
    uri: axum::http::Uri,
    headers: HeaderMap,
    ws: axum::extract::ws::WebSocketUpgrade,
) -> Response {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let refuse = |status: u16, words: &str| {
        s.state.lock().unwrap().term_refusals.push(status);
        (StatusCode::from_u16(status).unwrap(), words.to_string()).into_response()
    };
    if uri.query().is_some() {
        return refuse(
            400,
            "This address takes no query; credentials never travel in URLs.",
        );
    }
    if format!("http://{}", header("host")) != header("origin") {
        return refuse(403, "A terminal opens only from this console's own page.");
    }
    if headers.get("authorization").is_some() {
        return refuse(403, "Terminals open with a browser sign-in only.");
    }
    if !cookie_ok(&headers) || s.state.lock().unwrap().session_ended {
        return refuse(401, "Sign in as an installation-wide operator.");
    }
    let protocols = header("sec-websocket-protocol");
    if !protocols
        .split(',')
        .map(str::trim)
        .any(|p| p == format!("toolroll.key.{KEY}"))
    {
        return refuse(403, "This terminal isn't connected to Toolroll.");
    }
    if !s
        .state
        .lock()
        .unwrap()
        .terms
        .iter()
        .any(|t| t["id"] == json!(id) && t["endedAt"].is_null())
    {
        return refuse(404, "No such terminal.");
    }
    ws.protocols(["toolroll"])
        .on_upgrade(move |socket| term_session_loop(s, socket))
}

/// How a full-screen terminal's typed-input redraw starts (save the cursor, go to the top line).
const REDRAW: &[u8] = b"\x1b7\x1b[1;1H";

async fn term_session_loop(s: Shared, socket: axum::extract::ws::WebSocket) {
    use axum::extract::ws::Message;
    use futures_util::SinkExt;
    let (mut sink, mut source) = socket.split();
    // Bounded for the background stream (a client that stops reading holds the stream back here too), with a separate
    // priority lane for initial screen/hello and interactive keystroke redraws so a busy stream cannot starve input
    // processing or wedge 64 chunks ahead of each typed character.
    let (stream_tx, mut stream_rx) = tokio::sync::mpsc::channel::<Message>(64);
    let (priority_tx, mut priority_rx) = tokio::sync::mpsc::unbounded_channel::<Message>();
    let counted = s.clone();
    let writer = tokio::spawn(async move {
        let mut priority_open = true;
        let mut stream_open = true;
        while priority_open || stream_open {
            let m = tokio::select! {
                biased;
                msg = priority_rx.recv(), if priority_open => match msg {
                    Some(m) => m,
                    None => { priority_open = false; continue; }
                },
                msg = stream_rx.recv(), if stream_open => match msg {
                    Some(m) => m,
                    None => { stream_open = false; continue; }
                },
            };
            let (len, redraw) = match &m {
                Message::Binary(b) => (b.len() as u64, b.starts_with(REDRAW)),
                _ => (0, false),
            };
            if sink.send(m).await.is_err() {
                break;
            }
            let mut st = counted.state.lock().unwrap();
            st.term_bytes_sent += len;
            if redraw {
                st.term_redraw_at.push(std::time::Instant::now());
            }
        }
    });
    let (screen, stream, gap, echo, full, repeat, rate, end) = {
        let mut st = s.state.lock().unwrap();
        st.term_attaches += 1;
        (
            st.term_screen.clone(),
            st.term_stream.clone(),
            st.term_stream_gap_us,
            st.term_echo,
            st.term_full_screen,
            st.term_stream_repeat,
            st.term_stream_rate,
            st.term_stream_end.clone(),
        )
    };
    let rows = Arc::new(std::sync::atomic::AtomicU16::new(30));
    let mut typed = String::new();
    for chunk in screen {
        let _ = priority_tx.send(Message::Binary(chunk.into()));
    }
    let _ = priority_tx.send(Message::Text(
        r#"{"t":"hello","cols":100,"rows":30,"program":"shell","ended":false}"#.into(),
    ));
    let streamer = {
        let stream_tx = stream_tx.clone();
        let rows = rows.clone();
        let s = s.clone();
        tokio::spawn(async move {
            let started = std::time::Instant::now();
            let mut base = started;
            let mut paced = 0u64;
            let mut sent = 0u64;
            let in_full = |chunk: Vec<u8>| {
                if full {
                    let r = rows.load(std::sync::atomic::Ordering::Relaxed);
                    let mut c = format!("\x1b[2;{r}r\x1b[{r};1H").into_bytes();
                    c.extend_from_slice(&chunk);
                    c
                } else {
                    chunk
                }
            };
            if !stream.is_empty() {
                s.state.lock().unwrap().term_stream_started = Some(started);
            }
            for chunk in std::iter::repeat_n(stream, repeat).flatten() {
                {
                    let mut st = s.state.lock().unwrap();
                    st.term_stream_bytes = sent;
                    if st.term_stream_stop {
                        break;
                    }
                }
                let chunk = in_full(chunk);
                let len = chunk.len() as u64;
                if stream_tx.send(Message::Binary(chunk.into())).await.is_err() {
                    return;
                }
                sent += len;
                if rate > 0 {
                    paced += len;
                    let due = base + std::time::Duration::from_secs_f64(paced as f64 / rate as f64);
                    let now = std::time::Instant::now();
                    if due > now {
                        tokio::time::sleep_until(due.into()).await;
                    } else if now - due > std::time::Duration::from_millis(50) {
                        // Held back: carry on from here, no burst.
                        base = now;
                        paced = 0;
                    }
                } else if gap > 0 {
                    tokio::time::sleep(std::time::Duration::from_micros(gap)).await;
                }
            }
            {
                let mut st = s.state.lock().unwrap();
                st.term_stream_bytes = sent;
                st.term_stream_ended = Some(std::time::Instant::now());
            }
            if !end.is_empty() {
                let _ = stream_tx.send(Message::Binary(in_full(end).into())).await;
            }
        })
    };
    drop(stream_tx);
    while let Some(Ok(frame)) = source.next().await {
        match frame {
            Message::Text(text) => {
                let text = text.to_string();
                let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                {
                    let mut st = s.state.lock().unwrap();
                    st.term_frames.push(text.clone());
                    if v["t"] == "in" {
                        st.term_input_at.push(std::time::Instant::now());
                    }
                }
                if v["t"] == "resize" {
                    if let Some(r) = v["rows"].as_u64() {
                        rows.store(r as u16, std::sync::atomic::Ordering::Relaxed);
                    }
                }
                if v["t"] == "in" && full {
                    typed.push_str(v["d"].as_str().unwrap_or(""));
                    let line = format!(
                        "{}\x1b[2K\u{2301} {typed}\x1b8",
                        std::str::from_utf8(REDRAW).unwrap_or("")
                    );
                    let _ = priority_tx.send(Message::Binary(line.into_bytes().into()));
                } else if v["t"] == "in" && echo {
                    let typed = v["d"].as_str().unwrap_or("").replace('\r', "\r\n");
                    let _ = priority_tx.send(Message::Binary(typed.into_bytes().into()));
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    streamer.abort();
    drop(priority_tx);
    let _ = writer.await;
}
