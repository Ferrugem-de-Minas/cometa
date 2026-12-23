//! Cometa — backend em Rust.
//!
//! A interface (portada do Insomnia 10.3, Apache-2.0) roda no webview. Tudo que
//! antes dependia do processo principal do Electron/Node vive aqui:
//! sistema de arquivos, motor HTTP, WebSocket, Server-Sent Events, gRPC,
//! janela de autorização OAuth etc.

mod fs;
mod i18n;
mod githttp;
mod grpc;
mod background;
pub mod mcp;
#[cfg(target_os = "linux")]
mod memory;
mod mock;
mod plugins;
mod http;
mod oauth;
mod sse;
mod ws;
mod updater;

use serde_json::json;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[tauri::command]
fn js_log(level: String, message: String) {
    eprintln!("[webview:{level}] {message}");
}

#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

fn env_script(app: &tauri::AppHandle, mock_url: &str) -> String {
    let path = app.path();
    let s = |r: tauri::Result<std::path::PathBuf>| r.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let user_data = s(path.app_data_dir());
    let _ = std::fs::create_dir_all(&user_data);
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    let env = json!({
        "userData": user_data,
        "home": s(path.home_dir()),
        "temp": std::env::temp_dir().to_string_lossy(),
        "desktop": s(path.desktop_dir()),
        "documents": s(path.document_dir()),
        "downloads": s(path.download_dir()),
        "appPath": s(path.resource_dir()),
        "platform": platform,
        "arch": std::env::consts::ARCH,
        "version": app.package_info().version.to_string(),
        "sep": std::path::MAIN_SEPARATOR.to_string(),
        "debug": std::env::var("COMETA_DEBUG").is_ok(),
        "mockServerUrl": mock_url,
        "fsToken": fs::sync_token(),
    });
    format!("window.__COMETA_ENV__ = {env};")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .register_uri_scheme_protocol("cfs", |_ctx, request| fs::handle_sync(request))
        .manage(http::HttpState::default())
        .manage(ws::WsState::default())
        .manage(sse::SseState::default())
        .manage(grpc::GrpcState::default())
        .manage(mcp::McpState::default())
        .invoke_handler(tauri::generate_handler![
            js_log,
            restart_app,
            quit_app,
            fs::fs_read,
            fs::fs_write,
            fs::fs_meta,
            http::curl_request,
            http::cancel_curl_request,
            ws::ws_connect,
            ws::ws_send,
            ws::ws_close,
            sse::sse_connect,
            sse::sse_close,
            oauth::authorize_in_window,
            oauth::extract_postman_data_dump,
            grpc::grpc_start,
            grpc::grpc_send,
            grpc::grpc_commit,
            grpc::grpc_cancel,
            grpc::grpc_close_all,
            grpc::grpc_reflection,
            grpc::grpc_buf_reflection,
            mock::mock_api,
            plugins::install_plugin,
            githttp::git_http,
            background::save_background,
            mcp::mcp_command,
            mcp::mcp_attention,
            mcp::mcp_ready,
            mcp::mcp_reply,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let mock_file = handle.path().app_data_dir().ok().map(|d| d.join("mock-server.json"));
            let mock = mock::start(mock_file);
            let mock_url = mock.url.clone();
            app.manage(mock);
            #[cfg(target_os = "linux")]
            memory::limit_page();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Cometa")
                .background_color(background::load(&handle))
                .inner_size(1400.0, 900.0)
                .min_inner_size(900.0, 600.0)
                .initialization_script(&env_script(&handle, &mock_url))
                .disable_drag_drop_handler()
                .build()?;
            let _ = handle.get_webview_window("main").map(|w| w.set_focus());
            mcp::start(&handle);
            updater::start(&handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("erro ao iniciar o Cometa")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                mcp::stop();
                updater::install_on_exit(app);
            }
        });
}
