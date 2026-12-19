//! HTTP transport for Git sync.
//!
//! isomorphic-git runs in the webview; a browser `fetch` to a Git host is blocked by CORS, which
//! Electron's renderer didn't enforce for Insomnia. The renderer hands the request to this command.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct GitHttpRequest {
    url: String,
    method: Option<String>,
    #[serde(default)]
    headers: Vec<(String, String)>,
    /// base64
    body: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHttpResponse {
    url: String,
    method: String,
    status_code: u16,
    status_message: String,
    headers: Vec<(String, String)>,
    /// base64
    body: String,
}

#[tauri::command]
pub async fn git_http(request: GitHttpRequest) -> Result<GitHttpResponse, String> {
    let client = reqwest::Client::builder()
        .user_agent(concat!("git/isomorphic-git cometa/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?;
    let method = request.method.unwrap_or_else(|| "GET".into()).to_uppercase();
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(m, &request.url);
    for (k, v) in &request.headers {
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(body) = request.body {
        req = req.body(B64.decode(body).map_err(|e| e.to_string())?);
    }
    let resp = req.send().await.map_err(|e| {
        let mut msg = e.to_string();
        let mut src = std::error::Error::source(&e);
        while let Some(s) = src {
            msg.push_str(": ");
            msg.push_str(&s.to_string());
            src = s.source();
        }
        msg
    })?;
    let status = resp.status();
    let url = resp.url().to_string();
    let headers = resp
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str().to_string(), String::from_utf8_lossy(v.as_bytes()).to_string()))
        .collect();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    Ok(GitHttpResponse {
        url,
        method,
        status_code: status.as_u16(),
        status_message: status.canonical_reason().unwrap_or("").to_string(),
        headers,
        body: B64.encode(&bytes),
    })
}
