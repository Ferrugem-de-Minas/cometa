// Evaluated first in the script host iframe: borrow the parent's Tauri IPC and env.
(window as any).__TAURI_INTERNALS__ ??= (window.parent as any).__TAURI_INTERNALS__;
(window as any).__COMETA_ENV__ ??= (window.parent as any).__COMETA_ENV__;
export {};
