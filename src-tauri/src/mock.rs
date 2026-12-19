//! Built-in mock server.
//!
//! Insomnia's mock servers run either on Kong's cloud or on a self-hosted "mockbin". Cometa has no
//! cloud, so it ships its own mockbin-compatible server on 127.0.0.1:
//!
//! - `PUT /bin/upsert/{compoundId}` (header `insomnia-mock-method`) stores a HAR response.
//! - `GET /bin/log/{compoundId}` (same header) returns the requests received, as a HAR log.
//! - `ANY /bin/{mockServerId}{path}` answers with the stored response.
//!
//! The compound id is the mock server id followed by the route path, as the renderer builds it.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use serde_json::{json, Value};

const MAX_LOG_ENTRIES: usize = 200;

#[derive(Default)]
struct Store {
    /// "METHOD compoundId" -> HAR response
    bins: HashMap<String, Value>,
    /// "METHOD compoundId" -> HAR log entries
    logs: HashMap<String, Vec<Value>>,
}

#[derive(Clone)]
pub struct MockServer {
    store: Arc<Mutex<Store>>,
    file: Option<PathBuf>,
    pub url: String,
}

#[derive(Serialize)]
pub struct MockReply {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

fn key(method: &str, compound_id: &str) -> String {
    format!("{} {}", method.to_uppercase(), compound_id)
}

fn json_reply(status: u16, value: Value) -> MockReply {
    MockReply {
        status,
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: value.to_string(),
    }
}

impl MockServer {
    fn load(file: Option<PathBuf>) -> Store {
        let mut store = Store::default();
        if let Some(f) = &file {
            if let Ok(text) = std::fs::read_to_string(f) {
                if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) {
                    store.bins = map.into_iter().collect();
                }
            }
        }
        store
    }

    fn save(&self, store: &Store) {
        if let Some(f) = &self.file {
            let map: serde_json::Map<String, Value> = store.bins.clone().into_iter().collect();
            if let Some(parent) = f.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(f, Value::Object(map).to_string());
        }
    }

    /// Handles one request. Used by the TCP server and by the renderer's own API calls.
    pub fn handle(
        &self,
        method: &str,
        path_and_query: &str,
        headers: &[(String, String)],
        body: &[u8],
        client_ip: &str,
    ) -> MockReply {
        let method = method.to_uppercase();
        let (path, query) = match path_and_query.split_once('?') {
            Some((p, q)) => (p, q),
            None => (path_and_query, ""),
        };
        let header = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
        };
        let mock_method = header("insomnia-mock-method").unwrap_or_else(|| "GET".into());

        if method == "OPTIONS" && (path.starts_with("/bin/upsert/") || path.starts_with("/bin/log/")) {
            return MockReply { status: 204, headers: vec![], body: String::new() };
        }

        if let Some(compound_id) = path.strip_prefix("/bin/upsert/") {
            let har: Value = match serde_json::from_slice(body) {
                Ok(v) => v,
                Err(e) => return json_reply(400, json!({ "error": "Bad Request", "message": format!("Invalid HAR: {e}") })),
            };
            let mut store = self.store.lock().unwrap();
            store.bins.insert(key(&mock_method, compound_id), har);
            self.save(&store);
            return json_reply(200, json!(compound_id));
        }

        if let Some(compound_id) = path.strip_prefix("/bin/log/") {
            let store = self.store.lock().unwrap();
            let entries = store.logs.get(&key(&mock_method, compound_id)).cloned().unwrap_or_default();
            return json_reply(
                200,
                json!({
                    "log": {
                        "version": "1.2",
                        "creator": { "name": "Cometa mock server", "version": env!("CARGO_PKG_VERSION") },
                        "entries": entries,
                    }
                }),
            );
        }

        if let Some(compound_id) = path.strip_prefix("/bin/") {
            let compound_id = percent_encoding::percent_decode_str(compound_id).decode_utf8_lossy().to_string();
            let k = key(&method, &compound_id);
            let mut store = self.store.lock().unwrap();
            let Some(har) = store.bins.get(&k).cloned() else {
                return json_reply(
                    404,
                    json!({ "error": "Not Found", "message": format!("No mock route for {method} {compound_id}") }),
                );
            };

            // Log the request as a HAR entry.
            let host = header("host").unwrap_or_else(|| "127.0.0.1".into());
            let headers_size: usize = headers.iter().map(|(k, v)| k.len() + v.len() + 4).sum();
            let entry = json!({
                "startedDateTime": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                "clientIPAddress": client_ip,
                "request": {
                    "method": method,
                    "url": format!("http://{host}{path_and_query}"),
                    "httpVersion": "HTTP/1.1",
                    "cookies": [],
                    "headers": headers.iter().map(|(k, v)| json!({ "name": k, "value": v })).collect::<Vec<_>>(),
                    "queryString": url::form_urlencoded::parse(query.as_bytes())
                        .map(|(k, v)| json!({ "name": k, "value": v }))
                        .collect::<Vec<_>>(),
                    "postData": {
                        "mimeType": header("content-type").unwrap_or_default(),
                        "text": String::from_utf8_lossy(body),
                        "params": [],
                    },
                    "headersSize": headers_size,
                    "bodySize": body.len(),
                },
            });
            let log = store.logs.entry(k).or_default();
            log.push(entry);
            if log.len() > MAX_LOG_ENTRIES {
                let extra = log.len() - MAX_LOG_ENTRIES;
                log.drain(..extra);
            }
            drop(store);

            let status = har.get("status").and_then(Value::as_u64).unwrap_or(200) as u16;
            let mut out_headers: Vec<(String, String)> = har
                .get("headers")
                .and_then(Value::as_array)
                .map(|hs| {
                    hs.iter()
                        .filter_map(|h| {
                            let name = h.get("name")?.as_str()?.to_string();
                            let value = h.get("value").and_then(Value::as_str).unwrap_or_default().to_string();
                            Some((name, value))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let content = har.get("content");
            let mime = content
                .and_then(|c| c.get("mimeType"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            if !mime.is_empty() && !out_headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
                out_headers.push(("Content-Type".into(), mime.into()));
            }
            let text = content
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            return MockReply { status, headers: out_headers, body: text };
        }

        json_reply(
            200,
            json!({ "name": "Cometa mock server", "message": "Mock routes are served under /bin/{mockServerId}/{path}" }),
        )
    }
}

async fn serve_one(
    server: MockServer,
    req: Request<Incoming>,
    peer: SocketAddr,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let method = req.method().as_str().to_string();
    let path_and_query = req.uri().path_and_query().map(|p| p.as_str().to_string()).unwrap_or_else(|| "/".into());
    let headers: Vec<(String, String)> = req
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).to_string()))
        .collect();
    let body = req.into_body().collect().await.map(|b| b.to_bytes()).unwrap_or_default();
    let reply = server.handle(&method, &path_and_query, &headers, &body, &peer.ip().to_string());

    let mut builder = Response::builder()
        .status(reply.status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Headers", "*")
        .header("Access-Control-Allow-Methods", "*");
    for (k, v) in &reply.headers {
        builder = builder.header(k.as_str(), v.as_str());
    }
    Ok(builder
        .body(Full::new(Bytes::from(reply.body)))
        .unwrap_or_else(|_| Response::new(Full::new(Bytes::from_static(b"Invalid mock response")))))
}

/// Starts the server on the first free port from 4010 and returns it.
pub fn start(data_file: Option<PathBuf>) -> MockServer {
    let std_listener = (4010..4110)
        .find_map(|port| std::net::TcpListener::bind(("127.0.0.1", port)).ok())
        .or_else(|| std::net::TcpListener::bind(("127.0.0.1", 0)).ok());
    let store = Arc::new(Mutex::new(MockServer::load(data_file.clone())));
    let Some(std_listener) = std_listener else {
        return MockServer { store, file: data_file, url: String::new() };
    };
    let addr = std_listener.local_addr().expect("listener address");
    let server = MockServer { store, file: data_file, url: format!("http://127.0.0.1:{}", addr.port()) };
    let _ = std_listener.set_nonblocking(true);
    let srv = server.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(std_listener) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[mock] could not start: {e}");
                return;
            }
        };
        loop {
            let Ok((stream, peer)) = listener.accept().await else { continue };
            let srv = srv.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req| serve_one(srv.clone(), req, peer));
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service)
                    .await;
            });
        }
    });
    server
}

/// The renderer's own calls to the mock API, without going through HTTP.
#[tauri::command]
pub fn mock_api(
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    state: tauri::State<'_, MockServer>,
) -> MockReply {
    state.handle(&method, &path, &headers, body.unwrap_or_default().as_bytes(), "127.0.0.1")
}
