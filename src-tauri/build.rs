fn main() {
    // For Rust-only checks without a compiled Go core, set TAURI_CONFIG to
    // {"bundle":{"externalBin":null}} before `cargo clippy --all-targets -- -D warnings`
    // and `cargo test`. The dev URL keeps these checks independent of frontendDist.
    let manifest = tauri_build::AppManifest::new().commands(&[
        "core_request",
        "get_sidecar_state",
        "restart_sidecar",
        "open_external_url",
        "set_autostart",
        "get_autostart",
        "copy_text",
        "save_text_file",
        "open_text_file",
        "sync_tray_state",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("could not prepare HeadFacility Tauri build");
}
