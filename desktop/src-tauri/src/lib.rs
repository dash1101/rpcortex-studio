//! RPC Studio for the desktop: the browser tool (../../web) in a window, with the
//! computer's serial ports behind the same interface Web Serial gives a browser,
//! and boards paired for Wi-Fi reached over SSH (ssh.rs).
//!
//! The page is local files only. It can call the commands below and nothing else
//! (build.rs lists them; capabilities/default.json grants them to the one window),
//! and its content security policy (tauri.conf.json) lets it reach this app and the
//! RPCortex release files, nothing more: the SSH connections are made here, not by
//! the page.

pub mod serial;
pub mod ssh;

use tauri::ipc::{InvokeBody, Request};
use tauri_plugin_dialog::DialogExt;

/// What saving a file may be given at most: a firmware image is under 2 MB.
const SAVE_MAX: usize = 32 * 1024 * 1024;

/// Save bytes the page made (a file from the device, a firmware image) where the
/// person chooses, through the system's Save dialog. The page names the file; the
/// person picks the folder. Ok(None) when they cancel.
#[tauri::command]
async fn save_file(app: tauri::AppHandle, request: Request<'_>) -> Result<Option<String>, String> {
    let data = match request.body() {
        InvokeBody::Raw(b) => b.clone(),
        _ => return Err("expected the file's bytes".into()),
    };
    if data.len() > SAVE_MAX {
        return Err("too large to save".into());
    }
    let name = request
        .headers()
        .get("x-name")
        .and_then(|v| v.to_str().ok())
        .map(serial::percent_decode)
        .unwrap_or_default();
    let name = serial::safe_file_name(&name);
    let Some(path) = app.dialog().file().set_file_name(&name).blocking_save_file() else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, &data).map_err(|e| e.to_string())?;
    Ok(Some(path.display().to_string()))
}

/// The app with its commands and state, before it runs: run() below, and the
/// end-to-end check (examples/e2e.rs), start from the same one.
pub fn builder() -> tauri::Builder<tauri::Wry> {
    builder_with(ssh::Wifi::default())
}

/// The same, with the Wi-Fi key and pairings kept where `wifi` says.
pub fn builder_with(wifi: ssh::Wifi) -> tauri::Builder<tauri::Wry> {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(serial::Ports::default())
        .manage(wifi)
        .invoke_handler(tauri::generate_handler![
            serial::serial_list,
            serial::serial_open,
            serial::serial_write,
            serial::serial_signals,
            serial::serial_close,
            ssh::ssh_key,
            ssh::ssh_boards,
            ssh::ssh_remember,
            ssh::ssh_forget,
            ssh::ssh_open,
            ssh::ssh_write,
            ssh::ssh_close,
            save_file,
        ])
}

pub fn run() {
    builder().run(tauri::generate_context!()).expect("RPC Studio could not start");
}
