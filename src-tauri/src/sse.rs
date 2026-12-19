//! Streaming HTTP responses for "Event Stream" (Server-Sent Events) requests.
//! Replaces upstream's libcurl streaming mode. Emits on `sse-event`:
//! `{ id, kind: "timeline" | "response" | "data" | "end" | "error", ... }`.

use std::collections::HashMap;
use std::sync::Mutex;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::{Emitter, State};

use crate::http::{build_client, CurlOptions, Timeline};

#[derive(Default)]
pub struct SseState {
    inflight: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
}

fn emit(app: &tauri::AppHandle, id: &str, mut payload: Value) {
    payload["id"] = json!(id);
    payload["timestamp"] = json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0));
    let _ = app.emit("sse-event", payload);
}

#[tauri::command]
pub async fn sse_connect(app: tauri::AppHandle, options: CurlOptions, state: State<'_, SseState>) -> Result<(), String> {
    let id = options.request_id.clone();
    let id2 = id.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let id = id2;
        let mut tl = Timeline::new();
        let client = match build_client(&options, &mut tl, None) {
            Ok(c) => c,
            Err(e) => {
                emit(&app, &id, json!({ "kind": "timeline", "entries": tl.entries }));
                emit(&app, &id, json!({ "kind": "error", "message": e }));
                return;
            }
        };
        let method = reqwest::Method::from_bytes(options.method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut rb = client.request(method.clone(), options.url.as_str());
        let mut out = format!("{} {} HTTP/1.1\r\n", method, options.url);
        for (k, v) in &options.headers {
            rb = rb.header(k.as_str(), v.as_str());
            out.push_str(&format!("{k}: {v}\r\n"));
        }
        if !options.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("accept")) {
            rb = rb.header("Accept", "text/event-stream");
        }
        if let crate::http::BodyPayload::Text { text } = &options.body {
            if !text.is_empty() {
                rb = rb.body(text.clone());
            }
        }
        tl.push("HeaderOut", out);
        emit(&app, &id, json!({ "kind": "timeline", "entries": tl.entries }));

        let resp = match rb.send().await {
            Ok(r) => r,
            Err(e) => {
                emit(&app, &id, json!({ "kind": "error", "message": e.to_string() }));
                return;
            }
        };
        let headers: Vec<Value> = resp
            .headers()
            .iter()
            .map(|(k, v)| json!({ "name": k.as_str(), "value": v.to_str().unwrap_or("") }))
            .collect();
        emit(&app, &id, json!({
            "kind": "response",
            "statusCode": resp.status().as_u16(),
            "statusMessage": resp.status().canonical_reason().unwrap_or(""),
            "httpVersion": format!("{:?}", resp.version()),
            "headers": headers,
        }));
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(bytes) => emit(&app, &id, json!({ "kind": "data", "data": String::from_utf8_lossy(&bytes), "size": bytes.len() })),
                Err(e) => {
                    emit(&app, &id, json!({ "kind": "error", "message": e.to_string() }));
                    return;
                }
            }
        }
        emit(&app, &id, json!({ "kind": "end" }));
    });
    state.inflight.lock().unwrap().insert(id, handle);
    Ok(())
}

#[tauri::command]
pub fn sse_close(app: tauri::AppHandle, request_id: String, state: State<'_, SseState>) {
    if let Some(h) = state.inflight.lock().unwrap().remove(&request_id) {
        h.abort();
        emit(&app, &request_id, json!({ "kind": "end", "cancelled": true }));
    }
}
