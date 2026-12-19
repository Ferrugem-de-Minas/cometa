//! gRPC transport for Cometa.
//!
//! Upstream Insomnia runs gRPC in Electron's main process with @grpc/grpc-js. In Cometa the
//! renderer keeps doing what @grpc/proto-loader does (loading .proto files and turning JSON into
//! protobuf bytes and back), and this module only moves bytes over HTTP/2: calls of the four kinds
//! (unary, server streaming, client streaming, bidirectional), server reflection and the Buf
//! reflection API.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use bytes::{Buf, BufMut, Bytes};
use prost::Message;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Emitter, State};
use tokio::sync::mpsc;
use tokio_stream::wrappers::UnboundedReceiverStream;
use tonic::codec::{Codec, DecodeBuf, Decoder, EncodeBuf, Encoder};
use tonic::metadata::{AsciiMetadataKey, AsciiMetadataValue, BinaryMetadataKey, BinaryMetadataValue, MetadataMap};
use tonic::transport::{Channel, Endpoint};
use tonic::{Code, Status};

// ---------------------------------------------------------------------------------------------
// Raw bytes codec: the renderer serializes and deserializes messages itself.
// ---------------------------------------------------------------------------------------------

#[derive(Default, Clone)]
struct RawCodec;

struct RawEncoder;
struct RawDecoder;

impl Encoder for RawEncoder {
    type Item = Bytes;
    type Error = Status;
    fn encode(&mut self, item: Bytes, dst: &mut EncodeBuf<'_>) -> Result<(), Status> {
        dst.put(item);
        Ok(())
    }
}

impl Decoder for RawDecoder {
    type Item = Bytes;
    type Error = Status;
    fn decode(&mut self, src: &mut DecodeBuf<'_>) -> Result<Option<Bytes>, Status> {
        let n = src.remaining();
        Ok(Some(src.copy_to_bytes(n)))
    }
}

impl Codec for RawCodec {
    type Encode = Bytes;
    type Decode = Bytes;
    type Encoder = RawEncoder;
    type Decoder = RawDecoder;
    fn encoder(&mut self) -> RawEncoder {
        RawEncoder
    }
    fn decoder(&mut self) -> RawDecoder {
        RawDecoder
    }
}

// ---------------------------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------------------------

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TlsOptions {
    #[serde(default = "yes")]
    pub reject_unauthorized: bool,
    pub ca_certificate: Option<String>,
    pub client_cert: Option<String>,
    pub client_key: Option<String>,
}

fn yes() -> bool {
    true
}

/// Same rules as upstream's parseGrpcUrl: `grpcs://` turns TLS on, anything else is plain text.
fn parse_grpc_url(raw: &str) -> (String, bool) {
    let lower = raw.trim().to_lowercase();
    let (rest, tls) = if let Some(r) = lower.strip_prefix("grpcs://") {
        (r.to_string(), true)
    } else if let Some(r) = lower.strip_prefix("grpc://") {
        (r.to_string(), false)
    } else if let Some(r) = lower.strip_prefix("https://") {
        (r.to_string(), true)
    } else if let Some(r) = lower.strip_prefix("http://") {
        (r.to_string(), false)
    } else {
        (lower, false)
    };
    let host_port = rest.split('/').next().unwrap_or("").to_string();
    (host_port, tls)
}

fn split_host_port(host_port: &str, tls: bool) -> (String, u16) {
    let default_port = if tls { 443 } else { 80 };
    if let Some(stripped) = host_port.strip_prefix('[') {
        // [::1]:50051
        if let Some(end) = stripped.find(']') {
            let host = stripped[..end].to_string();
            let port = stripped[end + 1..].trim_start_matches(':').parse().unwrap_or(default_port);
            return (host, port);
        }
    }
    match host_port.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => (h.to_string(), p.parse().unwrap_or(default_port)),
        _ => (host_port.to_string(), default_port),
    }
}

async fn make_channel(url: &str, tls: &TlsOptions) -> Result<Channel, String> {
    let (host_port, enable_tls) = parse_grpc_url(url);
    if host_port.is_empty() {
        return Err("URL not specified".into());
    }
    let (host, port) = split_host_port(&host_port, enable_tls);
    let endpoint = Endpoint::from_shared(format!("http://{host_port}"))
        .map_err(|e| format!("Invalid URL: {e}"))?
        .connect_timeout(Duration::from_secs(20))
        .tcp_nodelay(true);

    if !enable_tls {
        return endpoint
            .connect()
            .await
            .map_err(|e| connection_error(&e));
    }

    let mut cfg = crate::ws::tls::client_config_from_pem(
        tls.reject_unauthorized,
        tls.ca_certificate.as_deref().map(str::as_bytes),
        tls.client_cert.as_deref().map(str::as_bytes),
        tls.client_key.as_deref().map(str::as_bytes),
    )?;
    cfg.alpn_protocols = vec![b"h2".to_vec()];
    let cfg = Arc::new(cfg);
    let endpoint = endpoint.origin(
        format!("https://{host_port}")
            .parse()
            .map_err(|e| format!("Invalid URL: {e}"))?,
    );
    let connector = tower::service_fn(move |_uri: http::Uri| {
        let cfg = cfg.clone();
        let host = host.clone();
        async move {
            let tcp = tokio::net::TcpStream::connect((host.as_str(), port)).await?;
            let _ = tcp.set_nodelay(true);
            let name = rustls::pki_types::ServerName::try_from(host.clone())
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e.to_string()))?;
            let stream = tokio_rustls::TlsConnector::from(cfg).connect(name, tcp).await?;
            Ok::<_, std::io::Error>(hyper_util::rt::TokioIo::new(stream))
        }
    });
    endpoint
        .connect_with_connector(connector)
        .await
        .map_err(|e| connection_error(&e))
}

/// Error text close to grpc-js, so upstream's connection error hints still match.
fn connection_error(e: &tonic::transport::Error) -> String {
    let mut msg = e.to_string();
    let mut source = std::error::Error::source(e);
    while let Some(s) = source {
        msg.push_str(": ");
        msg.push_str(&s.to_string());
        source = s.source();
    }
    let lower = msg.to_lowercase();
    if lower.contains("unknownissuer") || lower.contains("self signed") || lower.contains("self-signed") {
        return format!("14 UNAVAILABLE: self signed certificate in certificate chain ({msg})");
    }
    if lower.contains("certificate required") {
        return format!("14 UNAVAILABLE: certificate required ({msg})");
    }
    format!("14 UNAVAILABLE: No connection established ({msg})")
}

fn build_metadata(entries: &[(String, String)]) -> MetadataMap {
    let mut map = MetadataMap::new();
    for (name, value) in entries {
        let name = name.trim().to_lowercase();
        if name.is_empty() {
            continue;
        }
        if name.ends_with("-bin") {
            if let Ok(key) = BinaryMetadataKey::from_bytes(name.as_bytes()) {
                map.append_bin(key, BinaryMetadataValue::from_bytes(value.as_bytes()));
            }
        } else if let (Ok(key), Ok(val)) = (
            AsciiMetadataKey::from_bytes(name.as_bytes()),
            AsciiMetadataValue::try_from(value.as_str()),
        ) {
            map.append(key, val);
        }
    }
    map
}

fn metadata_json(map: &MetadataMap) -> Value {
    let mut obj = serde_json::Map::new();
    for kv in map.iter() {
        match kv {
            tonic::metadata::KeyAndValueRef::Ascii(k, v) => {
                obj.insert(k.to_string(), json!(v.to_str().unwrap_or_default()));
            }
            tonic::metadata::KeyAndValueRef::Binary(k, v) => {
                obj.insert(k.to_string(), json!(B64.encode(v.as_encoded_bytes())));
            }
        }
    }
    Value::Object(obj)
}

fn code_name(code: Code) -> &'static str {
    match code {
        Code::Ok => "OK",
        Code::Cancelled => "CANCELLED",
        Code::Unknown => "UNKNOWN",
        Code::InvalidArgument => "INVALID_ARGUMENT",
        Code::DeadlineExceeded => "DEADLINE_EXCEEDED",
        Code::NotFound => "NOT_FOUND",
        Code::AlreadyExists => "ALREADY_EXISTS",
        Code::PermissionDenied => "PERMISSION_DENIED",
        Code::ResourceExhausted => "RESOURCE_EXHAUSTED",
        Code::FailedPrecondition => "FAILED_PRECONDITION",
        Code::Aborted => "ABORTED",
        Code::OutOfRange => "OUT_OF_RANGE",
        Code::Unimplemented => "UNIMPLEMENTED",
        Code::Internal => "INTERNAL",
        Code::Unavailable => "UNAVAILABLE",
        Code::DataLoss => "DATA_LOSS",
        Code::Unauthenticated => "UNAUTHENTICATED",
    }
}

fn status_error_message(s: &Status) -> String {
    let code = s.code();
    format!("{} {}: {}", code as i32, code_name(code), s.message())
}

// ---------------------------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------------------------

struct CallHandle {
    tx: Option<mpsc::UnboundedSender<Bytes>>,
    task: tokio::task::JoinHandle<()>,
}

#[derive(Default)]
pub struct GrpcState {
    calls: Arc<Mutex<HashMap<String, CallHandle>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrpcStartOptions {
    request_id: String,
    url: String,
    path: String,
    /// unary | server | client | bidi
    method_type: String,
    #[serde(default)]
    metadata: Vec<(String, String)>,
    /// base64 of the first (and only) request message, for unary and server streaming calls.
    message: Option<String>,
    #[serde(default)]
    tls: TlsOptions,
}

fn emit(app: &tauri::AppHandle, id: &str, kind: &str, mut payload: Value) {
    if let Value::Object(ref mut m) = payload {
        m.insert("id".into(), json!(id));
        m.insert("kind".into(), json!(kind));
    }
    let _ = app.emit("grpc-event", payload);
}

fn emit_status_from(app: &tauri::AppHandle, id: &str, s: &Status) {
    emit(
        app,
        id,
        "status",
        json!({ "code": s.code() as i32, "details": s.message(), "metadata": metadata_json(s.metadata()) }),
    );
}

fn emit_error(app: &tauri::AppHandle, id: &str, s: &Status) {
    if s.code() == Code::Cancelled {
        return;
    }
    emit(
        app,
        id,
        "error",
        json!({ "code": s.code() as i32, "details": s.message(), "message": status_error_message(s) }),
    );
}

async fn run_call(
    app: tauri::AppHandle,
    opts: GrpcStartOptions,
    rx: Option<mpsc::UnboundedReceiver<Bytes>>,
    calls: Arc<Mutex<HashMap<String, CallHandle>>>,
) {
    let id = opts.request_id.clone();
    let finish = |app: &tauri::AppHandle| {
        emit(app, &id, "end", json!({}));
        calls.lock().unwrap().remove(&id);
    };

    let channel = match make_channel(&opts.url, &opts.tls).await {
        Ok(c) => c,
        Err(e) => {
            emit(&app, &id, "error", json!({ "code": 14, "message": e, "details": e }));
            emit(&app, &id, "status", json!({ "code": 14, "details": e, "metadata": {} }));
            finish(&app);
            return;
        }
    };
    let mut client = tonic::client::Grpc::new(channel);
    if let Err(e) = client.ready().await {
        let msg = format!("14 UNAVAILABLE: {e}");
        emit(&app, &id, "error", json!({ "code": 14, "message": msg, "details": msg }));
        finish(&app);
        return;
    }
    let path = match http::uri::PathAndQuery::from_maybe_shared(opts.path.clone()) {
        Ok(p) => p,
        Err(e) => {
            let msg = format!("Invalid method path {}: {e}", opts.path);
            emit(&app, &id, "error", json!({ "code": 12, "message": msg, "details": msg }));
            finish(&app);
            return;
        }
    };
    let metadata = build_metadata(&opts.metadata);
    let first = opts
        .message
        .as_deref()
        .map(|m| Bytes::from(B64.decode(m).unwrap_or_default()))
        .unwrap_or_default();

    fn with_meta<T>(body: T, metadata: &MetadataMap) -> tonic::Request<T> {
        let mut req = tonic::Request::new(body);
        *req.metadata_mut() = metadata.clone();
        req
    }

    match opts.method_type.as_str() {
        "unary" | "client" => {
            let result = if opts.method_type == "unary" {
                client.unary(with_meta(first, &metadata), path, RawCodec).await
            } else {
                let stream = UnboundedReceiverStream::new(rx.expect("client stream needs a channel"));
                client.client_streaming(with_meta(stream, &metadata), path, RawCodec).await
            };
            match result {
                Ok(resp) => {
                    let meta = metadata_json(resp.metadata());
                    let body = resp.into_inner();
                    emit(&app, &id, "data", json!({ "data": B64.encode(&body) }));
                    emit(&app, &id, "status", json!({ "code": 0, "details": "OK", "metadata": meta }));
                }
                Err(s) => {
                    emit_error(&app, &id, &s);
                    emit_status_from(&app, &id, &s);
                }
            }
            finish(&app);
        }
        "server" | "bidi" => {
            let result = if opts.method_type == "server" {
                client.server_streaming(with_meta(first, &metadata), path, RawCodec).await
            } else {
                let stream = UnboundedReceiverStream::new(rx.expect("bidi stream needs a channel"));
                client.streaming(with_meta(stream, &metadata), path, RawCodec).await
            };
            match result {
                Ok(resp) => {
                    let mut stream = resp.into_inner();
                    loop {
                        match stream.message().await {
                            Ok(Some(msg)) => emit(&app, &id, "data", json!({ "data": B64.encode(&msg) })),
                            Ok(None) => {
                                let trailers = stream.trailers().await.ok().flatten();
                                let meta = trailers.as_ref().map(metadata_json).unwrap_or(json!({}));
                                emit(&app, &id, "status", json!({ "code": 0, "details": "OK", "metadata": meta }));
                                break;
                            }
                            Err(s) => {
                                emit_error(&app, &id, &s);
                                emit_status_from(&app, &id, &s);
                                break;
                            }
                        }
                    }
                }
                Err(s) => {
                    emit_error(&app, &id, &s);
                    emit_status_from(&app, &id, &s);
                }
            }
            finish(&app);
        }
        other => {
            let msg = format!("Unknown gRPC method type {other}");
            emit(&app, &id, "error", json!({ "code": 12, "message": msg, "details": msg }));
            finish(&app);
        }
    }
}

#[tauri::command]
pub fn grpc_start(app: tauri::AppHandle, options: GrpcStartOptions, state: State<'_, GrpcState>) {
    let id = options.request_id.clone();
    let streams_in = matches!(options.method_type.as_str(), "client" | "bidi");
    let (tx, rx) = if streams_in {
        let (tx, rx) = mpsc::unbounded_channel::<Bytes>();
        (Some(tx), Some(rx))
    } else {
        (None, None)
    };
    let calls = state.calls.clone();
    if let Some(old) = calls.lock().unwrap().remove(&id) {
        old.task.abort();
    }
    // Hold the lock while spawning so a fast call can't finish before it's registered.
    let mut guard = calls.lock().unwrap();
    let task = tauri::async_runtime::spawn(run_call(app.clone(), options, rx, calls.clone()));
    let task = match task {
        tauri::async_runtime::JoinHandle::Tokio(t) => t,
    };
    guard.insert(id.clone(), CallHandle { tx, task });
    drop(guard);
    emit(&app, &id, "start", json!({}));
}

#[tauri::command]
pub fn grpc_send(request_id: String, data: String, state: State<'_, GrpcState>) -> Result<(), String> {
    let bytes = B64.decode(data).map_err(|e| e.to_string())?;
    let calls = state.calls.lock().unwrap();
    match calls.get(&request_id).and_then(|c| c.tx.as_ref()) {
        Some(tx) => tx.send(Bytes::from(bytes)).map_err(|_| "The stream is closed".to_string()),
        None => Err("No open stream for this request".into()),
    }
}

#[tauri::command]
pub fn grpc_commit(request_id: String, state: State<'_, GrpcState>) {
    if let Some(call) = state.calls.lock().unwrap().get_mut(&request_id) {
        call.tx.take();
    }
}

#[tauri::command]
pub fn grpc_cancel(app: tauri::AppHandle, request_id: String, state: State<'_, GrpcState>) {
    let removed = state.calls.lock().unwrap().remove(&request_id);
    if let Some(call) = removed {
        call.task.abort();
        emit(
            &app,
            &request_id,
            "status",
            json!({ "code": 1, "details": "Cancelled on client", "metadata": {} }),
        );
        emit(&app, &request_id, "end", json!({}));
    }
}

#[tauri::command]
pub fn grpc_close_all(state: State<'_, GrpcState>) {
    let mut calls = state.calls.lock().unwrap();
    for (_, call) in calls.drain() {
        call.task.abort();
    }
}

// ---------------------------------------------------------------------------------------------
// Server reflection (grpc.reflection.v1alpha, with v1 as a fallback)
// ---------------------------------------------------------------------------------------------

#[derive(Clone, PartialEq, prost::Message)]
struct ServerReflectionRequest {
    #[prost(string, tag = "1")]
    host: String,
    #[prost(oneof = "ReflectionRequestKind", tags = "3, 4, 7")]
    message_request: Option<ReflectionRequestKind>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
enum ReflectionRequestKind {
    #[prost(string, tag = "3")]
    FileByFilename(String),
    #[prost(string, tag = "4")]
    FileContainingSymbol(String),
    #[prost(string, tag = "7")]
    ListServices(String),
}

#[derive(Clone, PartialEq, prost::Message)]
struct ServerReflectionResponse {
    #[prost(string, tag = "1")]
    valid_host: String,
    #[prost(oneof = "ReflectionResponseKind", tags = "4, 6, 7")]
    message_response: Option<ReflectionResponseKind>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
enum ReflectionResponseKind {
    #[prost(message, tag = "4")]
    FileDescriptorResponse(FileDescriptorResponse),
    #[prost(message, tag = "6")]
    ListServicesResponse(ListServiceResponse),
    #[prost(message, tag = "7")]
    ErrorResponse(ErrorResponse),
}

#[derive(Clone, PartialEq, prost::Message)]
struct FileDescriptorResponse {
    #[prost(bytes = "vec", repeated, tag = "1")]
    file_descriptor_proto: Vec<Vec<u8>>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct ListServiceResponse {
    #[prost(message, repeated, tag = "1")]
    service: Vec<ServiceResponse>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct ServiceResponse {
    #[prost(string, tag = "1")]
    name: String,
}

#[derive(Clone, PartialEq, prost::Message)]
struct ErrorResponse {
    #[prost(int32, tag = "1")]
    error_code: i32,
    #[prost(string, tag = "2")]
    error_message: String,
}

struct Reflector {
    client: tonic::client::Grpc<Channel>,
    path: &'static str,
    metadata: MetadataMap,
}

impl Reflector {
    /// One request per stream, like grpc-reflection-js does.
    async fn ask(&mut self, kind: ReflectionRequestKind) -> Result<ServerReflectionResponse, Status> {
        let req = ServerReflectionRequest { host: String::new(), message_request: Some(kind) };
        let stream = tokio_stream::iter(vec![Bytes::from(req.encode_to_vec())]);
        let mut request = tonic::Request::new(stream);
        *request.metadata_mut() = self.metadata.clone();
        self.client.ready().await.map_err(|e| Status::unavailable(e.to_string()))?;
        let path = http::uri::PathAndQuery::from_static(self.path);
        let resp = self.client.streaming(request, path, RawCodec).await?;
        let mut stream = resp.into_inner();
        let first = stream
            .message()
            .await?
            .ok_or_else(|| Status::unknown("Empty reflection response"))?;
        ServerReflectionResponse::decode(first).map_err(|e| Status::internal(e.to_string()))
    }

    async fn files(&mut self, kind: ReflectionRequestKind) -> Result<Vec<Vec<u8>>, String> {
        match self.ask(kind).await.map_err(|s| status_error_message(&s))?.message_response {
            Some(ReflectionResponseKind::FileDescriptorResponse(f)) => Ok(f.file_descriptor_proto),
            Some(ReflectionResponseKind::ErrorResponse(e)) => Err(e.error_message),
            _ => Err("Unexpected reflection response".into()),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflectionOptions {
    url: String,
    #[serde(default)]
    metadata: Vec<(String, String)>,
    #[serde(default)]
    tls: TlsOptions,
}

/// Lists the services and, for each one, the FileDescriptorProto bytes (base64) of the file that
/// defines it plus every file it depends on.
#[tauri::command]
pub async fn grpc_reflection(options: ReflectionOptions) -> Result<Vec<Value>, String> {
    let channel = make_channel(&options.url, &options.tls).await?;
    let metadata = build_metadata(&options.metadata);
    let mut reflector = Reflector {
        client: tonic::client::Grpc::new(channel),
        path: "/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo",
        metadata,
    };
    let list = match reflector.ask(ReflectionRequestKind::ListServices("*".into())).await {
        Ok(r) => r,
        Err(s) if s.code() == Code::Unimplemented => {
            reflector.path = "/grpc.reflection.v1.ServerReflection/ServerReflectionInfo";
            reflector
                .ask(ReflectionRequestKind::ListServices("*".into()))
                .await
                .map_err(|s| status_error_message(&s))?
        }
        Err(s) => return Err(status_error_message(&s)),
    };
    let services: Vec<String> = match list.message_response {
        Some(ReflectionResponseKind::ListServicesResponse(l)) => l.service.into_iter().map(|s| s.name).collect(),
        Some(ReflectionResponseKind::ErrorResponse(e)) => return Err(e.error_message),
        _ => return Err("Unexpected reflection response".into()),
    };

    let mut cache: HashMap<String, Vec<u8>> = HashMap::new();
    let mut out = Vec::new();
    for service in services {
        let mut wanted: Vec<String> = Vec::new();
        let mut queue: Vec<Vec<u8>> = match reflector
            .files(ReflectionRequestKind::FileContainingSymbol(service.clone()))
            .await
        {
            Ok(files) => files,
            Err(e) => {
                eprintln!("[grpc] reflection could not resolve {service}: {e}");
                continue;
            }
        };
        let mut collected: Vec<String> = Vec::new();
        loop {
            for bytes in queue.drain(..) {
                let fd = prost_types::FileDescriptorProto::decode(bytes.as_slice()).map_err(|e| e.to_string())?;
                let name = fd.name().to_string();
                if !collected.contains(&name) {
                    collected.push(name.clone());
                }
                cache.entry(name).or_insert(bytes);
                for dep in fd.dependency {
                    if !collected.contains(&dep) && !wanted.contains(&dep) {
                        wanted.push(dep);
                    }
                }
            }
            let Some(next) = wanted.pop() else { break };
            if collected.contains(&next) {
                continue;
            }
            if let Some(bytes) = cache.get(&next) {
                queue.push(bytes.clone());
            } else {
                queue = reflector.files(ReflectionRequestKind::FileByFilename(next)).await?;
            }
        }
        let files: Vec<String> = collected
            .iter()
            .filter_map(|n| cache.get(n))
            .map(|b| B64.encode(b))
            .collect();
        out.push(json!({ "service": service, "files": files }));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Buf reflection API (buf.reflect.v1beta1.FileDescriptorSetService), Connect protocol over HTTP/1.1
// ---------------------------------------------------------------------------------------------

#[derive(Clone, PartialEq, prost::Message)]
struct GetFileDescriptorSetRequest {
    #[prost(string, tag = "1")]
    module: String,
    #[prost(string, tag = "2")]
    version: String,
    #[prost(string, repeated, tag = "3")]
    symbols: Vec<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
struct GetFileDescriptorSetResponse {
    #[prost(message, optional, tag = "1")]
    file_descriptor_set: Option<prost_types::FileDescriptorSet>,
    #[prost(string, tag = "2")]
    version: String,
}

/// Returns the module's FileDescriptorSet as base64, or null when the server sent none.
#[tauri::command]
pub async fn grpc_buf_reflection(url: String, module: String, api_key: String, user_agent: String) -> Result<Option<String>, String> {
    let endpoint = format!(
        "{}/buf.reflect.v1beta1.FileDescriptorSetService/GetFileDescriptorSet",
        url.trim_end_matches('/')
    );
    let body = GetFileDescriptorSetRequest { module, version: String::new(), symbols: vec![] }.encode_to_vec();
    let client = reqwest::Client::builder()
        .http1_only()
        .build()
        .map_err(|e| e.to_string())?;
    let mut req = client
        .post(&endpoint)
        .header("Content-Type", "application/proto")
        .header("Connect-Protocol-Version", "1")
        .header("User-Agent", user_agent)
        .body(body);
    if !api_key.is_empty() {
        req = req.header("Authorization", format!("Bearer {api_key}"));
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let code = serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(str::to_string))
            .unwrap_or_default();
        return Err(match (code.as_str(), status.as_u16()) {
            ("unauthenticated", _) | (_, 401) => "Invalid reflection server api key".into(),
            ("not_found", _) | (_, 404) => {
                "The reflection server api key doesn't have access to the module or the module does not exists".into()
            }
            _ => format!("Reflection server returned HTTP {status}: {}", String::from_utf8_lossy(&bytes)),
        });
    }
    let decoded = GetFileDescriptorSetResponse::decode(bytes).map_err(|e| e.to_string())?;
    Ok(decoded.file_descriptor_set.map(|set| B64.encode(set.encode_to_vec())))
}
