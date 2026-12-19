//! WebSocket client (replaces the Node `ws` package used by upstream's main
//! process). Each connection emits events on the `ws-event` channel:
//! `{ id, kind: "upgrade" | "unexpected" | "open" | "message" | "close" | "error", ... }`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Emitter, State};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::Message;

pub enum Outgoing {
    Text(String),
    Close(u16, String),
}

#[derive(Default)]
pub struct WsState {
    conns: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Outgoing>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WsOptions {
    pub id: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub protocols: Vec<String>,
    pub validate_ssl: bool,
    pub ca_cert_path: Option<String>,
    pub client_cert_path: Option<String>,
    pub client_key_path: Option<String>,
}

fn emit(app: &tauri::AppHandle, id: &str, mut payload: Value) {
    payload["id"] = json!(id);
    payload["timestamp"] = json!(std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0));
    let _ = app.emit("ws-event", payload);
}

pub mod tls {
    //! rustls client config honouring "validate SSL", custom CA and client certs.
    use std::sync::Arc;

    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
    use rustls::{DigitallySignedStruct, SignatureScheme};

    #[derive(Debug)]
    struct NoVerify;
    impl ServerCertVerifier for NoVerify {
        fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
            Ok(ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn verify_tls13_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
        }
    }

    fn pem_certs(bytes: &[u8]) -> Vec<CertificateDer<'static>> {
        let mut out = vec![];
        let text = String::from_utf8_lossy(bytes);
        for block in text.split("-----BEGIN CERTIFICATE-----").skip(1) {
            if let Some(body) = block.split("-----END CERTIFICATE-----").next() {
                let b64: String = body.chars().filter(|c| !c.is_whitespace()).collect();
                if let Ok(der) = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64) {
                    out.push(CertificateDer::from(der));
                }
            }
        }
        out
    }

    fn pem_key(bytes: &[u8]) -> Option<PrivateKeyDer<'static>> {
        let text = String::from_utf8_lossy(bytes);
        for (begin, kind) in [
            ("-----BEGIN PRIVATE KEY-----", 0),
            ("-----BEGIN RSA PRIVATE KEY-----", 1),
            ("-----BEGIN EC PRIVATE KEY-----", 2),
        ] {
            if let Some(rest) = text.split(begin).nth(1) {
                let body = rest.split("-----END").next()?;
                let b64: String = body.chars().filter(|c| !c.is_whitespace()).collect();
                let der = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b64).ok()?;
                return Some(match kind {
                    0 => PrivateKeyDer::Pkcs8(der.into()),
                    1 => PrivateKeyDer::Pkcs1(der.into()),
                    _ => PrivateKeyDer::Sec1(der.into()),
                });
            }
        }
        None
    }

    pub fn client_config(
        validate: bool,
        ca_path: Option<&str>,
        cert_path: Option<&str>,
        key_path: Option<&str>,
    ) -> Result<rustls::ClientConfig, String> {
        let ca = match ca_path {
            Some(p) => Some(std::fs::read(p).map_err(|e| format!("Could not read CA {p}: {e}"))?),
            None => None,
        };
        let cert = match cert_path {
            Some(p) => Some(std::fs::read(p).map_err(|e| e.to_string())?),
            None => None,
        };
        let key = match key_path {
            Some(p) => Some(std::fs::read(p).map_err(|e| e.to_string())?),
            None => None,
        };
        client_config_from_pem(validate, ca.as_deref(), cert.as_deref(), key.as_deref())
    }

    /// Same as `client_config`, but with the PEM contents instead of file paths.
    pub fn client_config_from_pem(
        validate: bool,
        ca_pem: Option<&[u8]>,
        cert_pem: Option<&[u8]>,
        key_pem: Option<&[u8]>,
    ) -> Result<rustls::ClientConfig, String> {
        let builder = rustls::ClientConfig::builder();
        let builder = if validate {
            let mut roots = rustls::RootCertStore::empty();
            roots.extend(webpki_roots_certs());
            if let Ok(native) = rustls_native_certs() {
                for c in native {
                    let _ = roots.add(c);
                }
            }
            if let Some(bytes) = ca_pem {
                for c in pem_certs(bytes) {
                    let _ = roots.add(c);
                }
            }
            builder.with_root_certificates(roots)
        } else {
            builder.dangerous().with_custom_certificate_verifier(Arc::new(NoVerify))
        };
        match (cert_pem, key_pem) {
            (Some(c), Some(k)) => {
                let certs = pem_certs(c);
                let key = pem_key(k).ok_or("Invalid private key")?;
                builder.with_client_auth_cert(certs, key).map_err(|e| e.to_string())
            }
            _ => Ok(builder.with_no_client_auth()),
        }
    }

    fn webpki_roots_certs() -> Vec<rustls::pki_types::TrustAnchor<'static>> {
        webpki_roots::TLS_SERVER_ROOTS.to_vec()
    }

    fn rustls_native_certs() -> Result<Vec<CertificateDer<'static>>, ()> {
        let res = rustls_native_certs::load_native_certs();
        Ok(res.certs)
    }
}

#[tauri::command]
pub async fn ws_connect(app: tauri::AppHandle, options: WsOptions, state: State<'_, WsState>) -> Result<(), String> {
    let id = options.id.clone();
    let mut request = options.url.as_str().into_client_request().map_err(|e| format!("Invalid URL: {e}"))?;
    {
        let h = request.headers_mut();
        for (k, v) in &options.headers {
            if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
                h.insert(name, value);
            }
        }
        if !options.protocols.is_empty() {
            if let Ok(v) = HeaderValue::from_str(&options.protocols.join(", ")) {
                h.insert("sec-websocket-protocol", v);
            }
        }
        if !h.contains_key("user-agent") {
            h.insert("user-agent", HeaderValue::from_static("Cometa"));
        }
    }

    // Raw request header text for the timeline (like `ws._req._header`).
    let mut header_text = format!(
        "GET {} HTTP/1.1\r\n",
        request.uri().path_and_query().map(|p| p.as_str()).unwrap_or("/")
    );
    for (k, v) in request.headers() {
        header_text.push_str(&format!("{}: {}\r\n", k, v.to_str().unwrap_or("")));
    }

    let tls_config = tls::client_config(
        options.validate_ssl,
        options.ca_cert_path.as_deref(),
        options.client_cert_path.as_deref(),
        options.client_key_path.as_deref(),
    )?;
    let connector = tokio_tungstenite::Connector::Rustls(Arc::new(tls_config));

    let (tx, mut rx) = mpsc::unbounded_channel::<Outgoing>();
    state.conns.lock().unwrap().insert(id.clone(), tx);
    let conns = state.conns.clone();

    tauri::async_runtime::spawn(async move {
        let result = tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(connector)).await;
        let (stream, response) = match result {
            Ok(v) => v,
            Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
                let headers: Vec<(String, String)> = resp
                    .headers()
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
                    .collect();
                let body = resp.body().as_ref().map(|b| String::from_utf8_lossy(b).into_owned()).unwrap_or_default();
                emit(&app, &id, json!({
                    "kind": "unexpected",
                    "statusCode": resp.status().as_u16(),
                    "statusMessage": resp.status().canonical_reason().unwrap_or(""),
                    "httpVersion": "1.1",
                    "headers": headers,
                    "requestHeader": header_text,
                    "body": body,
                }));
                conns.lock().unwrap().remove(&id);
                return;
            }
            Err(e) => {
                emit(&app, &id, json!({ "kind": "error", "message": e.to_string(), "code": "ECONNECT" }));
                conns.lock().unwrap().remove(&id);
                return;
            }
        };
        let headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_string()))
            .collect();
        emit(&app, &id, json!({
            "kind": "upgrade",
            "statusCode": response.status().as_u16(),
            "statusMessage": response.status().canonical_reason().unwrap_or("Switching Protocols"),
            "httpVersion": "1.1",
            "headers": headers,
            "requestHeader": header_text,
        }));
        emit(&app, &id, json!({ "kind": "open" }));

        let (mut write, mut read) = stream.split();
        let mut close_sent = false;
        loop {
            tokio::select! {
                out = rx.recv() => match out {
                    Some(Outgoing::Text(t)) => {
                        if let Err(e) = write.send(Message::Text(t)).await {
                            emit(&app, &id, json!({ "kind": "error", "message": e.to_string() }));
                        }
                    }
                    Some(Outgoing::Close(code, reason)) => {
                        close_sent = true;
                        let _ = write.send(Message::Close(Some(CloseFrame { code: CloseCode::from(code), reason: reason.into() }))).await;
                    }
                    None => break,
                },
                msg = read.next() => match msg {
                    Some(Ok(Message::Text(t))) => emit(&app, &id, json!({ "kind": "message", "data": t.to_string() })),
                    Some(Ok(Message::Binary(b))) => emit(&app, &id, json!({ "kind": "message", "data": String::from_utf8_lossy(&b), "binary": true })),
                    Some(Ok(Message::Close(frame))) => {
                        let (code, reason) = frame.map(|f| (u16::from(f.code), f.reason.to_string())).unwrap_or((1005, String::new()));
                        emit(&app, &id, json!({ "kind": "close", "code": code, "reason": reason, "wasClean": true }));
                        break;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        emit(&app, &id, json!({ "kind": "error", "message": e.to_string() }));
                        emit(&app, &id, json!({ "kind": "close", "code": 1006, "reason": e.to_string(), "wasClean": false }));
                        break;
                    }
                    None => {
                        emit(&app, &id, json!({ "kind": "close", "code": if close_sent { 1000 } else { 1006 }, "reason": "", "wasClean": close_sent }));
                        break;
                    }
                },
            }
        }
        conns.lock().unwrap().remove(&id);
    });
    Ok(())
}

#[tauri::command]
pub fn ws_send(id: String, data: String, state: State<'_, WsState>) -> Result<(), String> {
    let conns = state.conns.lock().unwrap();
    let tx = conns.get(&id).ok_or("WebSocket is not open")?;
    tx.send(Outgoing::Text(data)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ws_close(id: String, code: Option<u16>, reason: Option<String>, state: State<'_, WsState>) {
    if let Some(tx) = state.conns.lock().unwrap().get(&id) {
        let _ = tx.send(Outgoing::Close(code.unwrap_or(1000), reason.unwrap_or_default()));
    }
}
