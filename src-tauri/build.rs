fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
        let output = std::process::Command::new("pkg-config")
            .args(["--variable=pluginsdir", "gstreamer-1.0"])
            .output()
            .expect("GStreamer development files are required");
        assert!(
            output.status.success(),
            "Could not locate system GStreamer plugins"
        );
        let plugins =
            String::from_utf8(output.stdout).expect("GStreamer plugin path must be UTF-8");
        let plugins = plugins.trim();
        assert!(
            std::path::Path::new(plugins).is_absolute(),
            "GStreamer plugin path must be absolute"
        );
        println!("cargo:rustc-env=LVOVD_SYSTEM_GST_PLUGINS={plugins}");
    }
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_handshake",
            "download_destination",
            "choose_download_destination",
            "preview_download",
            "edit_download_source",
            "import_playlist",
            "edit_saved_video",
            "list_history",
            "delete_history",
            "clear_history",
            "cancel_edit_download_source",
            "start_download",
            "cancel_download",
            "retry_download_save",
            "open_download",
            "reveal_download",
            "subscribe_downloads",
            "acknowledge_downloads",
            "prepare_editor",
            "save_result",
            "save_results",
            "open_result_folder",
            "show_saved_result",
            "prepare_waveform",
            "cancel_editor",
            "cancel_waveform",
            "waveform_window",
            "runtime_health",
            "create_workbench",
            "list_workbenches",
            "subscribe_workbench",
            "acknowledge_workbench",
            "review_render",
            "review_conversion",
            "review_processing",
            "queue_processing",
            "cancel_processing",
            "discard_workbench",
            "cleanup_workbench",
            "cancel_intake",
            "pick_source",
            "remove_source",
            "shutdown_desktop",
        ]),
    ))
    .expect("build Tauri permission manifest");
}
