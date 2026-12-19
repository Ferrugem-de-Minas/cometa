//! HTTP engine — replaces upstream's libcurl integration.
//!
//! Receives a request already prepared by the webview (see
//! packages/insomnia/src/tauri/network/http.ts), performs it with reqwest and
//! returns the same structure upstream's `curlRequest` produced: a response
//! patch, a curl-like debug timeline and the headers of every hop
//! (redirects / auth challenges). The body is written to `responsesDir`.

use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use reqwest::cookie::{CookieStore, Jar};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

use crate::oauth::ntlm;

// ---------------------------------------------------------------------------
// Input / output
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Proxy {
    pub enabled: bool,
    pub http: String,
    pub https: String,
    pub no_proxy: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JarCookie {
    pub key: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub host_only: bool,
    pub expires: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AuthInfo {
    #[serde(rename = "type")]
    pub kind: String,
    pub username: String,
    pub password: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default)]
    pub workstation: String,
}

#[derive(Deserialize, Debug, Clone)]
pub struct ClientCert {
    pub cert: Option<String>,
    pub key: Option<String>,
    pub pfx: Option<String>,
    pub passphrase: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct MultipartParam {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(rename = "fileName", default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub multiline: Option<Value>,
    #[serde(default)]
    pub disabled: Option<bool>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BodyPayload {
    None,
    Text { text: String },
    File { path: String },
    Multipart { params: Vec<MultipartParam> },
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CurlOptions {
    pub request_id: String,
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: BodyPayload,
    pub boundary: String,
    pub responses_dir: String,
    pub socket_path: Option<String>,
    /// Some("") = suppress User-Agent; None = default.
    pub user_agent: Option<String>,
    pub follow_redirects: bool,
    pub max_redirects: i64,
    pub timeout_ms: u64,
    pub validate_ssl: bool,
    pub preferred_http_version: String,
    pub max_timeline_data_size_kb: u64,
    pub proxy: Proxy,
    pub send_cookies: bool,
    pub cookies: Vec<JarCookie>,
    pub extra_cookies: Vec<(String, String)>,
    pub auth: AuthInfo,
    pub certificates: Vec<ClientCert>,
    pub ca_cert_path: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct TimelineEntry {
    pub name: &'static str,
    pub timestamp: u128,
    pub value: String,
}

#[derive(Serialize, Clone)]
pub struct HeaderPair {
    pub name: String,
    pub value: String,
}

#[derive(Serialize, Clone)]
pub struct HeaderResult {
    pub headers: Vec<HeaderPair>,
    pub version: String,
    pub code: u16,
    pub reason: String,
}

#[derive(Default)]
pub struct HttpState {
    inflight: Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

pub struct Timeline {
    pub entries: Vec<TimelineEntry>,
}

impl Timeline {
    pub fn new() -> Self {
        Self { entries: vec![] }
    }
    pub fn text(&mut self, v: impl Into<String>) {
        self.push("Text", v);
    }
    pub fn push(&mut self, name: &'static str, v: impl Into<String>) {
        self.entries.push(TimelineEntry { name, timestamp: now_ms(), value: v.into() });
    }
}

pub fn describe_bytes(n: usize) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1024 * 1024 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{:.1} MB", n as f64 / 1024.0 / 1024.0)
    }
}

// ---------------------------------------------------------------------------
// Client construction
// ---------------------------------------------------------------------------

fn http_version_log(v: &str) -> &'static str {
    match v {
        "V1_0" => "Using HTTP 1.0",
        "V1_1" => "Using HTTP 1.1",
        "V2PriorKnowledge" => "Using HTTP/2 PriorKnowledge",
        "V2_0" => "Using HTTP/2",
        "v3" => "Using HTTP/3 (not available, falling back to the default)",
        _ => "Using default HTTP version",
    }
}

fn with_scheme(url: &str) -> String {
    let t = url.trim();
    if t.contains("://") {
        t.to_string()
    } else {
        format!("http://{t}")
    }
}

/// Builds a reqwest client configured like upstream configured libcurl.
pub fn build_client(
    o: &CurlOptions,
    tl: &mut Timeline,
    jar: Option<Arc<Jar>>,
) -> Result<reqwest::Client, String> {
    let mut b = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .danger_accept_invalid_certs(!o.validate_ssl)
        .tls_info(true)
        .connection_verbose(false);

    if let Some(jar) = jar {
        b = b.cookie_provider(jar);
    }

    if let Some(path) = &o.ca_cert_path {
        let pem = std::fs::read(path).map_err(|e| format!("Could not read CA certificate {path}: {e}"))?;
        for cert in reqwest::Certificate::from_pem_bundle(&pem).map_err(|e| format!("Invalid CA certificate: {e}"))? {
            b = b.add_root_certificate(cert);
        }
        tl.text(format!("Using CA certificate {path}"));
    }

    for c in &o.certificates {
        if let (Some(cert), key) = (&c.cert, &c.key) {
            let mut pem = std::fs::read(cert).map_err(|e| format!("Could not read certificate {cert}: {e}"))?;
            tl.text("Adding SSL PEM certificate");
            if let Some(key) = key {
                pem.extend_from_slice(b"\n");
                pem.extend(std::fs::read(key).map_err(|e| format!("Could not read key {key}: {e}"))?);
                tl.text("Adding SSL KEY certificate");
            }
            let id = reqwest::Identity::from_pem(&pem).map_err(|e| format!("Invalid client certificate: {e}"))?;
            b = b.identity(id);
        } else if let Some(pfx) = &c.pfx {
            tl.text(format!("P12/PFX certificates are not supported yet ({pfx}); convert it to PEM (cert + key)"));
        }
    }

    tl.text(http_version_log(&o.preferred_http_version));
    match o.preferred_http_version.as_str() {
        "V1_0" | "V1_1" => b = b.http1_only(),
        "V2PriorKnowledge" => b = b.http2_prior_knowledge(),
        _ => {}
    }

    if o.proxy.enabled {
        let scheme = if o.url.trim_start().to_lowercase().starts_with("https") { "https:" } else { "http:" };
        tl.text(format!("Enable network proxy for {scheme}"));
        let host = if scheme == "https:" { &o.proxy.https } else { &o.proxy.http };
        if !host.trim().is_empty() {
            let mut p = reqwest::Proxy::all(with_scheme(host)).map_err(|e| format!("Invalid proxy: {e}"))?;
            if !o.proxy.no_proxy.trim().is_empty() {
                p = p.no_proxy(reqwest::NoProxy::from_string(&o.proxy.no_proxy));
            }
            b = b.proxy(p);
        }
    } else {
        b = b.no_proxy();
    }

    if o.timeout_ms > 0 {
        b = b.timeout(Duration::from_millis(o.timeout_ms));
        tl.text(format!("Enable timeout of {}ms", o.timeout_ms));
    }
    tl.text(format!("{} SSL validation", if o.validate_ssl { "Enable" } else { "Disable" }));

    b.build().map_err(|e| format!("Could not create HTTP client: {e}"))
}

fn jar_from_cookies(o: &CurlOptions, tl: &mut Timeline) -> Arc<Jar> {
    let jar = Arc::new(Jar::default());
    if o.cookies.is_empty() {
        return jar;
    }
    let n = o.cookies.len();
    tl.text(format!("Enable cookie sending with jar of {n} cookie{}", if n == 1 { "" } else { "s" }));
    for c in &o.cookies {
        let domain = c.domain.trim_start_matches('.');
        if domain.is_empty() {
            continue;
        }
        let scheme = if c.secure { "https" } else { "http" };
        let path = if c.path.is_empty() { "/" } else { &c.path };
        let Ok(url) = url::Url::parse(&format!("{scheme}://{domain}{path}")) else { continue };
        let mut s = format!("{}={}; Path={}", c.key, c.value, path);
        if !c.host_only {
            s.push_str(&format!("; Domain={domain}"));
        }
        if let Some(exp) = &c.expires {
            s.push_str(&format!("; Expires={exp}"));
        }
        if c.secure {
            s.push_str("; Secure");
        }
        if c.http_only {
            s.push_str("; HttpOnly");
        }
        jar.add_cookie_str(&s, &url);
    }
    jar
}

// ---------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------

fn build_body(o: &CurlOptions) -> Result<Option<Vec<u8>>, String> {
    match &o.body {
        BodyPayload::None => Ok(None),
        BodyPayload::Text { text } => Ok(Some(text.clone().into_bytes())),
        BodyPayload::File { path } => std::fs::read(path)
            .map(Some)
            .map_err(|e| format!("Could not read body file {path}: {e}")),
        BodyPayload::Multipart { params } => {
            let mut out: Vec<u8> = vec![];
            let lb = b"\r\n";
            for p in params {
                if p.disabled == Some(true) {
                    continue;
                }
                let value = p.value.clone().unwrap_or_default();
                let file = p.file_name.clone().unwrap_or_default();
                if p.name.is_empty() && value.is_empty() && file.is_empty() {
                    continue;
                }
                out.extend(format!("--{}", o.boundary).as_bytes());
                out.extend(lb);
                if p.kind.as_deref() == Some("file") && !file.is_empty() {
                    let base = std::path::Path::new(&file)
                        .file_name()
                        .map(|f| f.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    let ct = mime_guess::from_path(&file).first_or_octet_stream().to_string();
                    out.extend(
                        format!(
                            "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"",
                            p.name.replace('"', "\\\""),
                            base.replace('"', "\\\"")
                        )
                        .as_bytes(),
                    );
                    out.extend(lb);
                    out.extend(format!("Content-Type: {ct}").as_bytes());
                    out.extend(lb);
                    out.extend(lb);
                    out.extend(std::fs::read(&file).map_err(|e| format!("Could not read {file}: {e}"))?);
                } else {
                    out.extend(format!("Content-Disposition: form-data; name=\"{}\"", p.name).as_bytes());
                    out.extend(lb);
                    if let Some(Value::String(ct)) = &p.multiline {
                        out.extend(format!("Content-Type: {ct}").as_bytes());
                        out.extend(lb);
                    }
                    out.extend(lb);
                    out.extend(value.as_bytes());
                }
                out.extend(lb);
            }
            out.extend(format!("--{}--", o.boundary).as_bytes());
            out.extend(lb);
            Ok(Some(out))
        }
    }
}

// ---------------------------------------------------------------------------
// Auth helpers
// ---------------------------------------------------------------------------

fn md5_hex(s: &str) -> String {
    use md5::{Digest, Md5};
    hex::encode(Md5::digest(s.as_bytes()))
}

fn sha256_hex(s: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(s.as_bytes()))
}

fn parse_challenge_params(s: &str) -> HashMap<String, String> {
    let re = regex::Regex::new(r#"(\w+)=(?:"([^"]*)"|([^,\s]*))"#).unwrap();
    re.captures_iter(s)
        .map(|c| {
            let k = c[1].to_lowercase();
            let v = c.get(2).or(c.get(3)).map(|m| m.as_str().to_string()).unwrap_or_default();
            (k, v)
        })
        .collect()
}

/// RFC 7616 digest response (MD5 / SHA-256, qop=auth).
fn digest_header(challenge: &str, method: &str, uri: &str, user: &str, pass: &str, nc: u32) -> String {
    let p = parse_challenge_params(challenge);
    let realm = p.get("realm").cloned().unwrap_or_default();
    let nonce = p.get("nonce").cloned().unwrap_or_default();
    let opaque = p.get("opaque").cloned();
    let algorithm = p.get("algorithm").cloned().unwrap_or_else(|| "MD5".into());
    let qop = p.get("qop").map(|q| if q.split(',').any(|x| x.trim() == "auth") { "auth".to_string() } else { q.clone() });
    let hash = |s: &str| if algorithm.to_uppercase().starts_with("SHA-256") { sha256_hex(s) } else { md5_hex(s) };
    let cnonce = hex::encode(rand::random::<[u8; 8]>());
    let mut ha1 = hash(&format!("{user}:{realm}:{pass}"));
    if algorithm.to_lowercase().ends_with("-sess") {
        ha1 = hash(&format!("{ha1}:{nonce}:{cnonce}"));
    }
    let ha2 = hash(&format!("{method}:{uri}"));
    let ncs = format!("{nc:08x}");
    let response = match &qop {
        Some(q) => hash(&format!("{ha1}:{nonce}:{ncs}:{cnonce}:{q}:{ha2}")),
        None => hash(&format!("{ha1}:{nonce}:{ha2}")),
    };
    let mut h = format!(
        "Digest username=\"{user}\", realm=\"{realm}\", nonce=\"{nonce}\", uri=\"{uri}\", algorithm={algorithm}, response=\"{response}\""
    );
    if let Some(q) = qop {
        h.push_str(&format!(", qop={q}, nc={ncs}, cnonce=\"{cnonce}\""));
    }
    if let Some(o) = opaque {
        h.push_str(&format!(", opaque=\"{o}\""));
    }
    h
}

/// Looks up credentials for `host` in ~/.netrc (or %HOME%\_netrc on Windows).
fn netrc_credentials(host: &str) -> Option<(String, String)> {
    let home = dirs::home_dir()?;
    let content = [".netrc", "_netrc"]
        .iter()
        .find_map(|f| std::fs::read_to_string(home.join(f)).ok())?;
    let tokens: Vec<&str> = content.split_whitespace().collect();
    let mut i = 0;
    let mut current: Option<String> = None;
    let mut login = None;
    let mut password = None;
    let mut found: Option<(String, String)> = None;
    let mut default: Option<(String, String)> = None;
    let mut flush = |cur: &Option<String>, l: &mut Option<String>, p: &mut Option<String>| {
        if let (Some(c), Some(l2), Some(p2)) = (cur, l.clone(), p.clone()) {
            if c == host && found.is_none() {
                found = Some((l2.clone(), p2.clone()));
            }
            if c == "default" && default.is_none() {
                default = Some((l2, p2));
            }
        }
        *l = None;
        *p = None;
    };
    while i < tokens.len() {
        match tokens[i] {
            "machine" => {
                flush(&current, &mut login, &mut password);
                current = tokens.get(i + 1).map(|s| s.to_string());
                i += 2;
            }
            "default" => {
                flush(&current, &mut login, &mut password);
                current = Some("default".into());
                i += 1;
            }
            "login" => {
                login = tokens.get(i + 1).map(|s| s.to_string());
                i += 2;
            }
            "password" => {
                password = tokens.get(i + 1).map(|s| s.to_string());
                i += 2;
            }
            _ => i += 1,
        }
    }
    flush(&current, &mut login, &mut password);
    found.or(default)
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

fn version_str(v: reqwest::Version) -> &'static str {
    match v {
        reqwest::Version::HTTP_09 => "HTTP/0.9",
        reqwest::Version::HTTP_10 => "HTTP/1.0",
        reqwest::Version::HTTP_11 => "HTTP/1.1",
        reqwest::Version::HTTP_2 => "HTTP/2",
        reqwest::Version::HTTP_3 => "HTTP/3",
        _ => "HTTP/1.1",
    }
}

fn decode_body(bytes: &[u8], encoding: &str, tl: &mut Timeline) -> Vec<u8> {
    let mut data = bytes.to_vec();
    for enc in encoding.split(',').map(|e| e.trim().to_lowercase()).rev() {
        let mut out = vec![];
        let ok = match enc.as_str() {
            "gzip" | "x-gzip" => flate2::read::MultiGzDecoder::new(&data[..]).read_to_end(&mut out).is_ok(),
            "deflate" => {
                flate2::read::ZlibDecoder::new(&data[..]).read_to_end(&mut out).is_ok()
                    || {
                        out.clear();
                        flate2::read::DeflateDecoder::new(&data[..]).read_to_end(&mut out).is_ok()
                    }
            }
            "br" => brotli::Decompressor::new(&data[..], 4096).read_to_end(&mut out).is_ok(),
            "identity" | "" => {
                out = data.clone();
                true
            }
            other => {
                tl.text(format!("Unsupported content encoding '{other}', body kept as received"));
                return data;
            }
        };
        if !ok {
            tl.text(format!("Failed to decode '{enc}' body, kept as received"));
            return bytes.to_vec();
        }
        data = out;
    }
    data
}

fn default_reason(code: u16) -> String {
    reqwest::StatusCode::from_u16(code)
        .ok()
        .and_then(|s| s.canonical_reason())
        .unwrap_or("")
        .to_string()
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

struct Hop {
    method: reqwest::Method,
    url: url::Url,
    body: Option<Vec<u8>>,
    headers: Vec<(String, String)>,
}

fn header_map(list: &[(String, String)]) -> HeaderMap {
    let mut map = HeaderMap::new();
    for (k, v) in list {
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.trim().as_bytes()), HeaderValue::from_str(v)) {
            map.append(name, value);
        }
    }
    map
}

fn request_target(url: &url::Url) -> String {
    let mut s = url.path().to_string();
    if let Some(q) = url.query() {
        s.push('?');
        s.push_str(q);
    }
    s
}

async fn perform(o: CurlOptions) -> Value {
    let started = Instant::now();
    let mut tl = Timeline::new();
    let error_out = |tl: Timeline, msg: String, status: &str, elapsed: f64| {
        json!({
            "patch": { "statusMessage": status, "error": msg, "elapsedTime": elapsed },
            "debugTimeline": tl.entries,
            "headerResults": [{ "version": "", "code": 0, "reason": "", "headers": [] }],
        })
    };

    if o.socket_path.is_some() {
        return error_out(tl, "Unix domain sockets are not supported by Cometa yet".into(), "Error", 0.0);
    }

    let jar = if o.send_cookies { Some(jar_from_cookies(&o, &mut tl)) } else { None };
    let client = match build_client(&o, &mut tl, jar.clone()) {
        Ok(c) => c,
        Err(e) => return error_out(tl, e, "Error", 0.0),
    };

    let mut url = match url::Url::parse(o.url.trim()) {
        Ok(u) => u,
        Err(e) => return error_out(tl, format!("Invalid URL '{}': {e}", o.url), "Error", 0.0),
    };
    let method = match reqwest::Method::from_bytes(o.method.as_bytes()) {
        Ok(m) => m,
        Err(_) => return error_out(tl, format!("Invalid method {}", o.method), "Error", 0.0),
    };
    let body = match build_body(&o) {
        Ok(b) => b,
        Err(e) => return error_out(tl, e, "Error", 0.0),
    };

    // Base headers (user agent / extra cookies / netrc)
    let mut base_headers = o.headers.clone();
    let has = |list: &Vec<(String, String)>, n: &str| list.iter().any(|(k, _)| k.eq_ignore_ascii_case(n));
    match &o.user_agent {
        Some(ua) if ua.is_empty() => {}
        _ => {
            if !has(&base_headers, "user-agent") {
                base_headers.push(("User-Agent".into(), format!("Cometa/{}", env!("CARGO_PKG_VERSION"))));
            }
        }
    }
    if o.send_cookies && !o.extra_cookies.is_empty() {
        let cookie = o.extra_cookies.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ");
        base_headers.push(("Cookie".into(), cookie));
    }
    if o.auth.kind == "netrc" {
        match url.host_str().and_then(netrc_credentials) {
            Some((u, p)) => {
                let token = base64::engine::general_purpose::STANDARD.encode(format!("{u}:{p}"));
                base_headers.push(("Authorization".into(), format!("Basic {token}")));
                tl.text("Using credentials from .netrc");
            }
            None => tl.text("No matching .netrc entry found"),
        }
    }

    let max_redirects = if o.max_redirects < 0 { 50 } else { o.max_redirects as usize };
    let mut hop = Hop { method, url: url.clone(), body, headers: base_headers };
    let mut header_results: Vec<HeaderResult> = vec![];
    let mut redirects = 0usize;
    let mut digest_nc = 0u32;
    let mut auth_tried = false;
    let mut ntlm_stage = 0u8;
    let mut bytes_read = 0usize;
    let original_host = url.host_str().map(|s| s.to_string());

    let final_response = loop {
        let host_changed = hop.url.host_str().map(|s| s.to_string()) != original_host;
        let mut headers = hop.headers.clone();
        if host_changed {
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization") && !k.eq_ignore_ascii_case("cookie"));
        }
        if o.auth.kind == "ntlm" && ntlm_stage == 0 && !host_changed {
            headers.push(("Authorization".into(), format!("NTLM {}", ntlm::negotiate_message_b64())));
            ntlm_stage = 1;
        }

        // Timeline: request
        if let Some(host) = hop.url.host_str() {
            let port = hop.url.port_or_known_default().unwrap_or(80);
            tl.text(format!("Trying {host}:{port}..."));
        }
        let mut out = format!("{} {} HTTP/1.1\r\nHost: {}", hop.method, request_target(&hop.url), hop.url.host_str().unwrap_or(""));
        if let Some(p) = hop.url.port() {
            out.push_str(&format!(":{p}"));
        }
        out.push_str("\r\n");
        if let Some(jar) = &jar {
            if let Some(c) = jar.cookies(&hop.url) {
                out.push_str(&format!("Cookie: {}\r\n", c.to_str().unwrap_or("")));
            }
        }
        for (k, v) in &headers {
            out.push_str(&format!("{k}: {v}\r\n"));
        }
        if let Some(b) = &hop.body {
            if !has(&headers, "content-length") {
                out.push_str(&format!("Content-Length: {}\r\n", b.len()));
            }
        }
        out.push_str("\r\n");
        tl.push("HeaderOut", out);
        if let Some(b) = &hop.body {
            if !b.is_empty() {
                let limit = (o.max_timeline_data_size_kb.max(1) as usize) * 1024;
                if b.len() <= limit {
                    tl.push("DataOut", String::from_utf8_lossy(b).into_owned());
                } else {
                    tl.push("DataOut", format!("({} hidden)", describe_bytes(b.len())));
                }
            }
        }

        let mut rb = client.request(hop.method.clone(), hop.url.clone()).headers(header_map(&headers));
        if let Some(b) = &hop.body {
            rb = rb.body(b.clone());
        }
        let resp = match rb.send().await {
            Ok(r) => r,
            Err(e) => {
                let mut msg = e.to_string();
                let mut src = std::error::Error::source(&e);
                while let Some(s) = src {
                    msg.push_str(&format!(": {s}"));
                    src = s.source();
                }
                if e.is_timeout() {
                    msg = format!("Timeout was reached ({msg})");
                }
                tl.text(msg.clone());
                return error_out(tl, msg, "Error", started.elapsed().as_secs_f64() * 1000.0);
            }
        };

        if let Some(addr) = resp.remote_addr() {
            tl.text(format!("Connected to {} ({}) port {}", hop.url.host_str().unwrap_or(""), addr.ip(), addr.port()));
        }
        let status = resp.status();
        let version = version_str(resp.version());
        let reason = status.canonical_reason().unwrap_or("").to_string();
        let resp_headers: Vec<HeaderPair> = resp
            .headers()
            .iter()
            .map(|(k, v)| HeaderPair { name: k.as_str().to_string(), value: String::from_utf8_lossy(v.as_bytes()).into_owned() })
            .collect();
        let mut hin = format!("{version} {} {reason}\r\n", status.as_u16());
        for h in &resp_headers {
            hin.push_str(&format!("{}: {}\r\n", h.name, h.value));
        }
        hin.push_str("\r\n");
        tl.push("HeaderIn", hin);
        header_results.push(HeaderResult {
            headers: resp_headers.clone(),
            version: version.to_string(),
            code: status.as_u16(),
            reason: if reason.is_empty() { default_reason(status.as_u16()) } else { reason },
        });

        let www_values: Vec<String> = resp
            .headers()
            .get_all("www-authenticate")
            .iter()
            .filter_map(|v| v.to_str().ok().map(|s| s.to_string()))
            .collect();
        let www = |scheme: &str| www_values.iter().find(|v| v.to_lowercase().starts_with(scheme)).cloned();

        // Digest challenge
        if status.as_u16() == 401 && o.auth.kind == "digest" && !auth_tried {
            if let Some(ch) = www("digest") {
                let _ = resp.bytes().await;
                digest_nc += 1;
                auth_tried = true;
                let value = digest_header(&ch, hop.method.as_str(), &request_target(&hop.url), &o.auth.username, &o.auth.password, digest_nc);
                tl.text(format!("Server auth using Digest with user '{}'", o.auth.username));
                hop.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                hop.headers.push(("Authorization".into(), value));
                continue;
            }
        }
        // NTLM challenge
        if status.as_u16() == 401 && o.auth.kind == "ntlm" && ntlm_stage == 1 {
            if let Some(ch) = www("ntlm") {
                let token = ch[4..].trim();
                match ntlm::authenticate_message_b64(token, &o.auth.username, &o.auth.password, &o.auth.domain, &o.auth.workstation) {
                    Ok(t3) => {
                        let _ = resp.bytes().await;
                        tl.text(format!("Server auth using NTLM with user '{}'", o.auth.username));
                        hop.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                        hop.headers.push(("Authorization".into(), format!("NTLM {t3}")));
                        ntlm_stage = 2;
                        continue;
                    }
                    Err(e) => tl.text(format!("NTLM failed: {e}")),
                }
            }
        }

        // Redirects
        let is_redirect = matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308);
        if is_redirect && o.follow_redirects {
            if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()).map(|s| s.to_string()) {
                if redirects >= max_redirects {
                    let msg = format!("Maximum ({max_redirects}) redirects followed");
                    tl.text(msg.clone());
                    return error_out(tl, msg, "Error", started.elapsed().as_secs_f64() * 1000.0);
                }
                match hop.url.join(&loc) {
                    Ok(next) => {
                        let body = resp.bytes().await.unwrap_or_default();
                        bytes_read += body.len();
                        redirects += 1;
                        tl.text(format!("Issue another request to this URL: '{next}'"));
                        let code = status.as_u16();
                        let to_get = code == 303 || ((code == 301 || code == 302) && hop.method == reqwest::Method::POST);
                        if to_get && hop.method != reqwest::Method::HEAD {
                            hop.method = reqwest::Method::GET;
                            hop.body = None;
                            hop.headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-type") && !k.eq_ignore_ascii_case("content-length"));
                        }
                        hop.url = next;
                        url = hop.url.clone();
                        continue;
                    }
                    Err(e) => tl.text(format!("Invalid redirect location '{loc}': {e}")),
                }
            }
        }
        break resp;
    };

    // Read body
    let encoding = final_response
        .headers()
        .get("content-encoding")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let final_url = final_response.url().to_string();
    let raw = match final_response.bytes().await {
        Ok(b) => b,
        Err(e) => {
            let msg = format!("Failed to read response body: {e}");
            return error_out(tl, msg, "Error", started.elapsed().as_secs_f64() * 1000.0);
        }
    };
    bytes_read += raw.len();
    if !raw.is_empty() {
        tl.text(format!("Received {} chunk", describe_bytes(raw.len())));
    }
    let body = if encoding.is_empty() { raw.to_vec() } else { decode_body(&raw, &encoding, &mut tl) };
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;
    tl.text(format!("Connection to host {} left intact", url.host_str().unwrap_or("")));

    let _ = std::fs::create_dir_all(&o.responses_dir);
    let body_path = std::path::Path::new(&o.responses_dir).join(format!("{}.response", uuid::Uuid::new_v4()));
    if let Err(e) = std::fs::write(&body_path, &body) {
        return error_out(tl, format!("Could not save response: {e}"), "Error", elapsed);
    }

    json!({
        "patch": {
            "bytesContent": body.len(),
            "bytesRead": bytes_read,
            "elapsedTime": elapsed,
            "url": final_url,
        },
        "debugTimeline": tl.entries,
        "headerResults": header_results,
        "responseBodyPath": body_path.to_string_lossy(),
    })
}

#[tauri::command]
pub async fn curl_request(options: CurlOptions, state: State<'_, HttpState>) -> Result<Value, String> {
    let id = options.request_id.clone();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let handle = tauri::async_runtime::spawn(async move {
        let _ = tx.send(perform(options).await);
    });
    state.inflight.lock().unwrap().insert(id.clone(), handle);
    let result = rx.await;
    state.inflight.lock().unwrap().remove(&id);
    Ok(result.unwrap_or_else(|_| {
        json!({
            "patch": { "statusMessage": "Abort", "error": "Request aborted", "elapsedTime": 0 },
            "debugTimeline": [],
            "headerResults": [{ "version": "", "code": 0, "reason": "", "headers": [] }],
        })
    }))
}

#[tauri::command]
pub fn cancel_curl_request(request_id: String, state: State<'_, HttpState>) {
    if let Some(h) = state.inflight.lock().unwrap().remove(&request_id) {
        h.abort();
    }
}
