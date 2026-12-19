//! Cor de fundo da janela: a do último tema usado, para não piscar branco ao abrir.

use std::path::PathBuf;

use tauri::{window::Color, AppHandle, Manager};

/// Fundo do tema Cometa, o padrão (plugins/themes/cometa.ts).
const DEFAULT: Color = Color(23, 26, 33, 255);

fn file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join("window-background"))
}

fn parse(hex: &str) -> Option<Color> {
    let hex = hex.trim().strip_prefix('#').filter(|h| h.len() == 6 && h.is_ascii())?;
    let part = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
    Some(Color(part(0)?, part(2)?, part(4)?, 255))
}

pub fn load(app: &AppHandle) -> Color {
    file(app).and_then(|f| std::fs::read_to_string(f).ok()).and_then(|s| parse(&s)).unwrap_or(DEFAULT)
}

/// A interface avisa a cor (#rrggbb) sempre que aplica um tema.
#[tauri::command]
pub fn save_background(app: AppHandle, color: String) {
    if let (Some(_), Some(file)) = (parse(&color), file(&app)) {
        let _ = std::fs::write(file, color);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_so_cor_valida() {
        assert_eq!(parse("#0e10ff\n"), Some(Color(14, 16, 255, 255)));
        assert!(["", "#fff", "0e1015", "#zzzzzz", "#ééé"].iter().all(|c| parse(c).is_none()));
    }
}
