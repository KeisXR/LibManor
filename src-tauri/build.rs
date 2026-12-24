fn main() {
    // Only the separate Windows history build declares this feature.
    println!("cargo:rustc-check-cfg=cfg(feature, values(\"experimental-local-history\"))");
    let windows =
        tauri_build::WindowsAttributes::new().app_manifest(include_str!("windows/app.manifest"));
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("failed to build Tauri application");
    // tauri-build links its resource (including Common Controls v6) into app
    // binaries only. The library test executable also needs it when mocking Tauri.
    #[cfg(all(windows, target_env = "msvc"))]
    println!(
        "cargo:rustc-link-search=native={}",
        std::env::var("OUT_DIR").unwrap()
    );
}
