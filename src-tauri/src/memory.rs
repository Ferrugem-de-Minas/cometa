//! Asks WebKit to give memory back. Without a limit it keeps caches and compiled code until the
//! computer itself runs short.

use std::{ffi::CStr, sync::OnceLock};

use webkit2gtk::{
    glib::{
        gobject_ffi::{g_type_class_ref, GObject, GObjectClass, GParamSpec, GValue},
        translate::{IntoGlib, ToGlibPtr},
        value::ToValue,
        prelude::StaticType,
    },
    MemoryPressureSettings, WebContext,
};

/// In MB. WebKit starts cleaning at a third of it and cleans everything it can from half on.
/// Going over it closes nothing: that is the kill threshold, which is off by default.
const LIMIT: u32 = 400;
const CHECK_SECONDS: f64 = 10.0;

type SetProperty = unsafe extern "C" fn(*mut GObject, u32, *mut GValue, *mut GParamSpec);
static ORIGINAL: OnceLock<SetProperty> = OnceLock::new();

/// Must run before the first window. The setting is only accepted while the WebContext is created,
/// and Tauri creates it without a way to pass settings, so this fills in the empty value that
/// GObject sends for it.
pub fn limit_page() {
    // SAFETY: called once, on the main thread, before any WebContext exists. The class is never
    // released, and WebKit defines `set_property` with this signature.
    unsafe {
        let class = g_type_class_ref(WebContext::static_type().into_glib()) as *mut GObjectClass;
        if class.is_null() {
            return;
        }
        if let Some(original) = (*class).set_property {
            if ORIGINAL.set(original).is_ok() {
                (*class).set_property = Some(set_property);
            }
        }
    }
}

unsafe extern "C" fn set_property(object: *mut GObject, id: u32, value: *mut GValue, spec: *mut GParamSpec) {
    let Some(original) = ORIGINAL.get() else { return };
    if CStr::from_ptr((*spec).name).to_bytes() != b"memory-pressure-settings" {
        return original(object, id, value, spec);
    }
    let mut settings = MemoryPressureSettings::new();
    settings.set_memory_limit(LIMIT);
    settings.set_poll_interval(CHECK_SECONDS);
    let settings = settings.to_value();
    original(object, id, settings.to_glib_none().0 as *mut GValue, spec);
}
