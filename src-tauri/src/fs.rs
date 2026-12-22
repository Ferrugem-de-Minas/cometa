//! Filesystem bridge used by the webview's `fs` shim.
//!
//! Upstream ran with Node's `fs` available in the renderer. Here the same
//! operations are served by Rust, both asynchronously (Tauri commands) and
//! synchronously (custom `cfs` URI scheme queried with a sync XHR).

use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawStat {
    size: u64,
    is_file: bool,
    is_dir: bool,
    is_symlink: bool,
    mtime_ms: f64,
    ctime_ms: f64,
    atime_ms: f64,
    birthtime_ms: f64,
    mode: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    name: String,
    is_dir: bool,
    is_file: bool,
    is_symlink: bool,
}

/// Error serialized as `{code, message}` so the JS side can rebuild a Node-style error.
pub fn fs_error(e: std::io::Error) -> String {
    use std::io::ErrorKind::*;
    let code = match e.kind() {
        NotFound => "ENOENT",
        PermissionDenied => "EACCES",
        AlreadyExists => "EEXIST",
        InvalidInput => "EINVAL",
        DirectoryNotEmpty => "ENOTEMPTY",
        NotADirectory => "ENOTDIR",
        IsADirectory => "EISDIR",
        _ => "EIO",
    };
    json!({ "code": code, "message": e.to_string() }).to_string()
}

fn ms(t: std::io::Result<std::time::SystemTime>) -> f64 {
    t.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn stat(path: &str) -> Result<RawStat, String> {
    let meta = fs::metadata(path).map_err(fs_error)?;
    let link = fs::symlink_metadata(path).map(|m| m.file_type().is_symlink()).unwrap_or(false);
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode()
    };
    #[cfg(not(unix))]
    let mode = if meta.is_dir() { 0o40755 } else { 0o100644 };
    Ok(RawStat {
        size: meta.len(),
        is_file: meta.is_file(),
        is_dir: meta.is_dir(),
        is_symlink: link,
        mtime_ms: ms(meta.modified()),
        ctime_ms: ms(meta.modified()),
        atime_ms: ms(meta.accessed()),
        birthtime_ms: ms(meta.created()),
        mode,
    })
}

pub fn read(path: &str) -> Result<Vec<u8>, String> {
    fs::read(path).map_err(fs_error)
}

pub fn write(path: &str, data: &[u8], append: bool) -> Result<(), String> {
    if let Some(parent) = Path::new(path).parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(fs_error)?;
        }
    }
    let mut f = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(path)
        .map_err(fs_error)?;
    f.write_all(data).map_err(fs_error)
}

pub fn readdir(path: &str) -> Result<Vec<DirEntry>, String> {
    let mut out = vec![];
    for entry in fs::read_dir(path).map_err(fs_error)? {
        let entry = entry.map_err(fs_error)?;
        let ft = entry.file_type().map_err(fs_error)?;
        out.push(DirEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir: ft.is_dir(),
            is_file: ft.is_file(),
            is_symlink: ft.is_symlink(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

pub fn remove(path: &str, recursive: bool, force: bool) -> Result<(), String> {
    let p = Path::new(path);
    let res = match fs::symlink_metadata(p) {
        Err(e) => Err(e),
        Ok(m) if m.is_dir() => {
            if recursive {
                fs::remove_dir_all(p)
            } else {
                fs::remove_dir(p)
            }
        }
        Ok(_) => fs::remove_file(p),
    };
    match res {
        Err(e) if force && e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other.map_err(fs_error),
    }
}

fn copy_recursive(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_recursive(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(from, to).map(|_| ())
    }
}

/// Metadata / small operations, dispatched by name. Returns a JSON value.
pub fn meta(op: &str, args: &Value) -> Result<Value, String> {
    let s = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let b = |k: &str| args.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
    match op {
        "stat" => serde_json::to_value(stat(&s("path"))?).map_err(|e| e.to_string()),
        "exists" => Ok(json!(Path::new(&s("path")).exists())),
        "mkdir" => {
            let p = s("path");
            let r = if b("recursive") { fs::create_dir_all(&p) } else { fs::create_dir(&p) };
            match r {
                Err(e) if b("recursive") && e.kind() == std::io::ErrorKind::AlreadyExists => Ok(Value::Null),
                other => other.map(|_| Value::Null).map_err(fs_error),
            }
        }
        "readdir" => serde_json::to_value(readdir(&s("path"))?).map_err(|e| e.to_string()),
        "remove" => remove(&s("path"), b("recursive"), b("force")).map(|_| Value::Null),
        "rename" => {
            let to = s("to");
            if let Some(parent) = Path::new(&to).parent() {
                let _ = fs::create_dir_all(parent);
            }
            fs::rename(s("from"), &to).map(|_| Value::Null).map_err(fs_error)
        }
        "copy" => copy_recursive(Path::new(&s("from")), Path::new(&s("to")))
            .map(|_| Value::Null)
            .map_err(fs_error),
        "realpath" => fs::canonicalize(s("path"))
            .map(|p| json!(p.to_string_lossy()))
            .map_err(fs_error),
        _ => Err(json!({"code": "ENOSYS", "message": format!("unknown op {op}")}).to_string()),
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn fs_read(path: String) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
pub async fn fs_write(path: String, data: String, append: bool) -> Result<(), String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| json!({"code": "EINVAL", "message": e.to_string()}).to_string())?;
    tauri::async_runtime::spawn_blocking(move || write(&path, &bytes, append))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn fs_meta(op: String, args: Value) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || meta(&op, &args))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Sync channel: cfs://localhost/<op>  (x-args header = JSON)
// ---------------------------------------------------------------------------

/// Secret of this run, given only to the main page. Any page can request `cfs://`, including the
/// HTML of a response shown in the preview; without the secret it gets nothing.
pub fn sync_token() -> &'static str {
    static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| uuid::Uuid::new_v4().to_string())
}

pub fn handle_sync(request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    if request.method() == tauri::http::Method::OPTIONS {
        return tauri::http::Response::builder()
            .status(204)
            .header("Access-Control-Allow-Origin", "*")
            .header("Access-Control-Allow-Headers", "*")
            .header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
            .body(vec![])
            .unwrap();
    }
    if request.headers().get("x-token").and_then(|v| v.to_str().ok()) != Some(sync_token()) {
        return tauri::http::Response::builder().status(403).body(vec![]).unwrap();
    }
    let op = request.uri().path().trim_start_matches('/').to_string();
    let args: Value = request
        .headers()
        .get("x-args")
        .and_then(|v| v.to_str().ok())
        .map(|v| percent_encoding::percent_decode_str(v).decode_utf8_lossy().into_owned())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null);
    let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("").to_string();

    let result: Result<Vec<u8>, String> = match op.as_str() {
        "read" => read(&path),
        "write" => {
            let append = args.get("append").and_then(|v| v.as_bool()).unwrap_or(false);
            write(&path, request.body(), append).map(|_| b"null".to_vec())
        }
        other => meta(other, &args).map(|v| v.to_string().into_bytes()),
    };

    let builder = tauri::http::Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Headers", "*")
        .header("Content-Type", "application/octet-stream");
    match result {
        Ok(body) => builder.status(200).body(body).unwrap(),
        Err(err) => builder.status(500).body(err.into_bytes()).unwrap(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exists(token: Option<&str>) -> tauri::http::Response<Vec<u8>> {
        let mut request = tauri::http::Request::builder().method("POST").uri("cfs://localhost/exists").header("x-args", r#"{"path":"/"}"#);
        if let Some(token) = token {
            request = request.header("x-token", token);
        }
        handle_sync(request.body(vec![]).unwrap())
    }

    #[test]
    fn sync_channel_needs_the_token() {
        assert_eq!(exists(None).status(), 403);
        assert_eq!(exists(Some("wrong")).status(), 403);
        let ok = exists(Some(sync_token()));
        assert_eq!((ok.status().as_u16(), ok.body().as_slice()), (200, b"true".as_slice()));
    }
}
