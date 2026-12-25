fn main() {
    // The page may call these commands and nothing else: listing them here makes
    // Tauri refuse any command a capability (capabilities/default.json) does not grant.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "serial_list",
            "serial_open",
            "serial_write",
            "serial_signals",
            "serial_close",
            "ssh_key",
            "ssh_boards",
            "ssh_remember",
            "ssh_forget",
            "ssh_open",
            "ssh_open_password",
            "ssh_scan",
            "ssh_probe",
            "studio_settings",
            "studio_settings_set",
            "ssh_write",
            "ssh_close",
            "save_file",
            "bootsel_drives",
            "bootsel_write",
            "fix_serial_access",
            "startup_mark",
            "image_build_info",
            "image_build_pick_source",
            "image_build_start",
            "image_build_poll",
            "image_build_image",
            "dot_device",
            "dot_here",
        ]),
    ))
    .expect("tauri build step");
}
