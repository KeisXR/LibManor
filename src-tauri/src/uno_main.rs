fn main() {
    let mode = std::env::args_os().nth(1);
    #[cfg(windows)]
    if mode.as_deref() == Some(std::ffi::OsStr::new("--amsi-scan")) {
        tauri_app_lib::amsi_worker::run();
        return;
    }
    match mode.as_deref().and_then(|v| v.to_str()) {
        Some("--uno-host") => tauri_app_lib::uno_host::run(false),
        Some("--uno-trial") => tauri_app_lib::uno_host::run(true),
        Some("--mcp") => tauri_app_lib::uno_host::relay(true),
        Some("--mcp-dev") => tauri_app_lib::uno_host::relay(false),
        _ => {}
    }
}
