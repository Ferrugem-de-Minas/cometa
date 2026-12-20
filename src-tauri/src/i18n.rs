//! Interface language: Portuguese when the system is in Portuguese, English otherwise.
//! Both versions of a text stay side by side: `tr("Salvar", "Save")`, or `trf!` when it has values.

use std::sync::OnceLock;

pub fn portuguese() -> bool {
    static PT: OnceLock<bool> = OnceLock::new();
    *PT.get_or_init(|| cfg!(test) || sys_locale::get_locale().is_some_and(|l| l.to_lowercase().starts_with("pt")))
}

pub fn tr(portuguese_text: &'static str, english_text: &'static str) -> &'static str {
    if portuguese() {
        portuguese_text
    } else {
        english_text
    }
}

/// `format!` with the text in both languages: `trf!("Porta {port}", "Port {port}")`.
#[macro_export]
macro_rules! trf {
    ($pt:literal, $en:literal $(, $($arg:tt)*)?) => {
        if $crate::i18n::portuguese() {
            format!($pt $(, $($arg)*)?)
        } else {
            format!($en $(, $($arg)*)?)
        }
    };
}
