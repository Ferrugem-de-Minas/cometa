#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `cometa mcp`: ponte entre o Claude Code e o app aberto, sem janela.
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        cometa_lib::mcp::stdio();
    } else {
        cometa_lib::run()
    }
}
