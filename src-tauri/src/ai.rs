//! Assistente de IA: o Claude pela assinatura de quem usa o app, com o `claude`
//! (Claude Code) instalado neste computador e o login dele.
//!
//! Cada pedido é um `claude -p` sem ferramentas, sem configurações, sem CLAUDE.md e
//! sem memória, numa pasta vazia. O Claude devolve uma resposta no formato pedido;
//! quem mexe nas coleções é a interface (packages/insomnia/src/ai).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::oneshot;

const TIMEOUT: Duration = Duration::from_secs(300);
const NOT_INSTALLED: &str = "O Claude Code não está instalado neste computador.";

#[derive(Default)]
pub struct AiState {
    login: tokio::sync::Mutex<Option<Child>>,
    running: Mutex<HashMap<String, oneshot::Sender<()>>>,
}

/// Procura o `claude` também fora do PATH: pelo menu, o app não herda o do terminal.
fn find() -> Option<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    let mut candidates: Vec<PathBuf> =
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).map(|d| d.join("claude")).collect();
    for rel in [".local/bin/claude", ".claude/local/claude", ".npm-global/bin/claude", "bin/claude"] {
        candidates.push(home.join(rel));
    }
    candidates.push("/usr/local/bin/claude".into());
    candidates.push("/usr/bin/claude".into());
    if let Ok(dirs) = std::fs::read_dir(home.join(".nvm/versions/node")) {
        let mut v: Vec<_> = dirs.flatten().map(|d| d.path().join("bin/claude")).collect();
        v.sort();
        candidates.extend(v.into_iter().rev());
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn command(bin: &Path) -> Command {
    let mut c = Command::new(bin);
    c.env("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1")
        .env("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env_remove("CLAUDECODE")
        .env_remove("ANTHROPIC_API_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // As bibliotecas do AppImage são do Cometa, não do Claude Code.
    if std::env::var_os("APPIMAGE").is_some() {
        c.env_remove("LD_LIBRARY_PATH");
    }
    c
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    installed: bool,
    logged_in: bool,
    email: String,
}

fn parse_status(json: &str) -> Status {
    let v: Value = serde_json::from_str(json).unwrap_or_default();
    Status {
        installed: true,
        logged_in: v["loggedIn"].as_bool().unwrap_or(false),
        email: v["email"].as_str().unwrap_or_default().into(),
    }
}

#[tauri::command]
pub async fn ai_status() -> Status {
    let Some(bin) = find() else { return Status::default() };
    let mut c = command(&bin);
    c.args(["auth", "status", "--json"]);
    match tokio::time::timeout(Duration::from_secs(20), c.output()).await {
        Ok(Ok(o)) => parse_status(&String::from_utf8_lossy(&o.stdout)),
        _ => Status { installed: true, ..Default::default() },
    }
}

/// Começa o `claude auth login` e abre a página no navegador. A interface consulta
/// o `ai_status` até o login aparecer.
#[tauri::command]
pub async fn ai_login(app: AppHandle, state: State<'_, AiState>) -> Result<String, String> {
    let bin = find().ok_or(NOT_INSTALLED)?;
    let mut slot = state.login.lock().await;
    *slot = None; // um login novo substitui o anterior
    let mut c = command(&bin);
    // BROWSER=true: quem abre o navegador é o Cometa.
    c.args(["auth", "login", "--claudeai"]).env("BROWSER", "true");
    let mut child = c.spawn().map_err(|e| e.to_string())?;
    let mut out = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut err = child.stderr.take().unwrap();
    let find_url = async {
        while let Ok(Some(line)) = out.next_line().await {
            if let Some(url) = line.split_whitespace().find(|w| w.starts_with("https://")) {
                return Some(url.to_string());
            }
        }
        None
    };
    let Ok(Some(url)) = tokio::time::timeout(Duration::from_secs(20), find_url).await else {
        return Err("O login do Claude não respondeu. Rode `claude auth login` no terminal.".into());
    };
    // Continua lendo a saída, para o processo não travar com o cano cheio.
    tokio::spawn(async move { while let Ok(Some(_)) = out.next_line().await {} });
    tokio::spawn(async move {
        let _ = err.read_to_end(&mut Vec::new()).await;
    });
    *slot = Some(child);
    let _ = app.opener().open_url(&url, None::<&str>);
    Ok(url)
}

#[tauri::command]
pub async fn ai_login_code(state: State<'_, AiState>, code: String) -> Result<(), String> {
    let mut slot = state.login.lock().await;
    let stdin = slot.as_mut().and_then(|c| c.stdin.as_mut()).ok_or("Clique em \"Conectar ao Claude\" de novo.")?;
    stdin.write_all(format!("{}\n", code.trim()).as_bytes()).await.map_err(|e| e.to_string())
}

/// Um pedido ao Claude, com a resposta no formato do `schema`.
#[tauri::command]
pub async fn ai_ask(
    app: AppHandle,
    state: State<'_, AiState>,
    id: String,
    model: String,
    system: String,
    prompt: String,
    schema: Value,
) -> Result<Value, String> {
    let workdir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("claude");
    let (tx, rx) = oneshot::channel();
    state.running.lock().unwrap().insert(id.clone(), tx);
    // Ao cancelar, o `ask` é descartado e o kill_on_drop encerra o processo.
    let result = tokio::select! {
        r = ask(&workdir, &model, &system, &prompt, &schema) => r,
        _ = rx => Err("cancelado".into()),
    };
    state.running.lock().unwrap().remove(&id);
    result
}

#[tauri::command]
pub fn ai_cancel(state: State<'_, AiState>, id: String) {
    if let Some(tx) = state.running.lock().unwrap().remove(&id) {
        let _ = tx.send(());
    }
}

async fn ask(workdir: &Path, model: &str, system: &str, prompt: &str, schema: &Value) -> Result<Value, String> {
    let bin = find().ok_or(NOT_INSTALLED)?;
    std::fs::create_dir_all(workdir).map_err(|e| e.to_string())?;
    let schema = schema.to_string();
    let mut c = command(&bin);
    c.current_dir(workdir).args(["-p", "--output-format", "json", "--json-schema", &schema]);
    c.args(["--tools", "", "--setting-sources", "", "--strict-mcp-config"]);
    c.args(["--no-session-persistence", "--disable-slash-commands", "--model", model, "--system-prompt", system]);
    let mut child = c.spawn().map_err(|e| format!("Não consegui rodar o Claude Code: {e}"))?;
    let mut stdin = child.stdin.take().unwrap();
    // Se o processo morrer antes de ler tudo, o motivo está na saída dele.
    let _ = stdin.write_all(prompt.as_bytes()).await;
    drop(stdin);
    let out = tokio::time::timeout(TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| "O Claude demorou demais para responder.".to_string())?
        .map_err(|e| e.to_string())?;
    parse_result(&String::from_utf8_lossy(&out.stdout), &String::from_utf8_lossy(&out.stderr))
}

fn parse_result(stdout: &str, stderr: &str) -> Result<Value, String> {
    let short = |s: &str| s.trim().chars().take(300).collect::<String>();
    let v: Value = serde_json::from_str(stdout.trim())
        .map_err(|_| format!("Claude Code: {}", short(if stderr.trim().is_empty() { stdout } else { stderr })))?;
    if v["subtype"] != "success" || v["is_error"] == true {
        let r = v["result"].as_str().unwrap_or("erro sem mensagem");
        if r.contains("Not logged in") || r.contains("/login") || r.contains("authentication") {
            return Err("O Claude não está conectado.".into());
        }
        return Err(format!("Claude: {}", short(r)));
    }
    v.get("structured_output").cloned().ok_or("O Claude não devolveu a resposta no formato pedido.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_resultado_e_status() {
        let ok = r#"{"subtype":"success","is_error":false,"structured_output":{"mensagem":"oi"}}"#;
        assert_eq!(parse_result(ok, "").unwrap()["mensagem"], "oi");
        let off = r#"{"subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}"#;
        assert!(parse_result(off, "").unwrap_err().contains("não está conectado"));
        assert!(parse_result("lixo", "erro feio").unwrap_err().contains("erro feio"));
        let s = parse_status(r#"{"loggedIn":true,"email":"a@b.c"}"#);
        assert!(s.installed && s.logged_in && s.email == "a@b.c");
        assert!(!parse_status("").logged_in);
    }
}
