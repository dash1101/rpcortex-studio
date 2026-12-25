//! RPC Studio for the desktop: the browser tool (../../web) in a window, with the
//! computer's serial ports behind the same interface Web Serial gives a browser,
//! boards paired for Wi-Fi reached over SSH (ssh.rs) and found on the network
//! (scan.rs), OS images built from an RPCortex checkout chosen in a folder picker
//! (imagebuild.rs), a word to Dot, the cat on the desktop, when a device comes or goes
//! (dot.rs), and its settings in the file it shares with the terminal program and
//! Orbit (config.rs).
//!
//! The page is local files only. It can call the commands below and nothing else
//! (build.rs lists them; capabilities/default.json grants them to the one window),
//! and its content security policy (tauri.conf.json) lets it reach this app and the
//! RPCortex release files, nothing more: the SSH connections are made here, not by
//! the page.

pub mod access;
pub mod bootsel;
pub mod config;
pub mod dot;
pub mod imagebuild;
pub mod scan;
pub mod serial;
pub mod ssh;
pub mod timing;

use tauri::ipc::{InvokeBody, Request};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

/// The app's id, its Tauri identifier: on Linux also the name of its apps-menu
/// entry (Orbit's, app.novalabs.rpcstudio.desktop) and icon.
pub const APP_ID: &str = "app.novalabs.rpcstudio";

/// The window's icon, the R mark at 256 px: set on the window itself, since a
/// title bar that is given none (Linux) shows a blank one.
const WINDOW_ICON: &[u8] = include_bytes!("../icons/128x128@2x.png");

/// Linux: name the program after its app id before GTK starts. GTK gives that name
/// to the window, as its Wayland app id and its X11 WM_CLASS, and that is how KDE,
/// GNOME and the rest find the apps-menu entry, and with it the icon, for a window.
/// Left alone, the name is the file's (rpc-studio, or whatever the AppImage is
/// called), which no entry is named after. Not GTK's own application id, which would
/// also make it one instance only (the single-instance plugin does that, in run()).
///
/// Measured on X11 (a real window under Xvfb, WM_CLASS read with python-xlib): the
/// instance is `app.novalabs.rpcstudio` and the class `App.novalabs.rpcstudio` (GDK
/// capitalises the first letter), which linux/main.desktop's StartupWMClass matches
/// without regard to case. On Wayland GTK 3 sends g_get_prgname() as the xdg-toplevel
/// app_id (gdk/wayland/gdkwindow-wayland.c, gdk_wayland_window_create_xdg_toplevel),
/// which is the same string. Wayland has no window icon request, so the icon in a
/// taskbar comes only from the entry the app_id is matched to.
/// DEVICE-UNCONFIRMED: how KDE Plasma then pairs it with an entry. The .deb installs
/// "RPC Studio.desktop" (the bundler names the file after the product), found through
/// StartupWMClass; Orbit installs app.novalabs.rpcstudio.desktop. An AppImage run
/// by itself has no entry at all, so Plasma shows a generic icon for it.
pub fn name_the_program() {
    #[cfg(target_os = "linux")]
    glib::set_prgname(Some(APP_ID));
}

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

/// A page starting to load (the first time, or again after a reload) owns no port
/// and no session yet: any the last page left open are closed, so the board is free
/// for it. A page that has loaded gets the window's icon (set again, cheaply, in case
/// the window manager came late).
pub fn page_loaded(webview: &tauri::Webview<tauri::Wry>, p: &tauri::webview::PageLoadPayload<'_>) {
    match p.event() {
        tauri::webview::PageLoadEvent::Started => {
            timing::mark("page load started");
            webview.state::<serial::Ports>().close_all();
            webview.state::<dot::Dot>().nothing();
            let app = webview.app_handle().clone();
            tauri::async_runtime::spawn(async move { app.state::<ssh::Wifi>().close_all().await });
        }
        tauri::webview::PageLoadEvent::Finished => {
            timing::mark("page load finished");
            if let Ok(icon) = tauri::image::Image::from_bytes(WINDOW_ICON) {
                let _ = webview.window().set_icon(icon);
            }
        }
    }
}

/// The app with its commands and state, before it runs: run() below, and the
/// end-to-end check (examples/e2e.rs), start from the same one.
pub fn builder() -> tauri::Builder<tauri::Wry> {
    builder_with(ssh::Wifi::default())
}

/// The same, with the Wi-Fi key and pairings kept where `wifi` says.
pub fn builder_with(wifi: ssh::Wifi) -> tauri::Builder<tauri::Wry> {
    builder_at(wifi, config::Settings::default())
}

/// The same, with the settings file `settings` names (the checks use one of their own).
pub fn builder_at(wifi: ssh::Wifi, settings: config::Settings) -> tauri::Builder<tauri::Wry> {
    assemble(tauri::Builder::default(), wifi, settings, dot::Dot::for_checks())
}

/// The commands, plugins and state on `b`. The checks use it through builder_at; the
/// program itself, through run(), starts from a builder that already has the
/// single-instance plugin, which has to be the first one registered. The checks do not
/// have it: one run while the app is open would otherwise hand itself to that app and exit.
fn assemble(b: tauri::Builder<tauri::Wry>, wifi: ssh::Wifi, settings: config::Settings, dot: dot::Dot) -> tauri::Builder<tauri::Wry> {
    name_the_program();
    b.plugin(tauri_plugin_dialog::init())
        .manage(serial::Ports::default())
        .manage(wifi)
        .manage(settings)
        .manage(imagebuild::Builds::default())
        .manage(dot)
        .on_window_event(dot::window_event)
        .on_page_load(page_loaded)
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
            ssh::ssh_open_password,
            scan::ssh_scan,
            scan::ssh_probe,
            config::studio_settings,
            config::studio_settings_set,
            ssh::ssh_write,
            ssh::ssh_close,
            save_file,
            bootsel::bootsel_drives,
            bootsel::bootsel_write,
            access::fix_serial_access,
            timing::startup_mark,
            imagebuild::image_build_info,
            imagebuild::image_build_pick_source,
            imagebuild::image_build_start,
            imagebuild::image_build_poll,
            imagebuild::image_build_image,
            dot::dot_device,
            dot::dot_here,
        ])
}

/// A second launch: this window comes forward instead of a second one opening, and a
/// `--theme` it was given becomes the theme, as if the first launch had had it.
/// DEVICE-UNCONFIRMED on Wayland: a compositor may refuse to give focus to a window
/// that did not ask for it (KDE then marks its taskbar entry instead).
fn launched_again(app: &tauri::AppHandle, argv: Vec<String>, _cwd: String) {
    app.state::<config::Settings>().launched_again(&argv);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn run() {
    timing::begin();
    timing::mark("main");
    assemble(
        tauri::Builder::default().plugin(tauri_plugin_single_instance::init(launched_again)),
        ssh::Wifi::default(),
        config::Settings::default(),
        dot::Dot::default(),
    )
        .setup(|app| {
            timing::mark("setup: window created");
            if let (Some(w), Ok(icon)) = (app.get_webview_window("main"), tauri::image::Image::from_bytes(WINDOW_ICON)) {
                let _ = w.set_icon(icon);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("RPC Studio could not start");
}

#[cfg(test)]
mod tests {
    /// The three places that name the app to the desktop must agree: the id the
    /// window is given (APP_ID), the Tauri identifier, and the entry's StartupWMClass.
    #[test]
    fn the_window_class_the_entry_and_the_identifier_agree() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["identifier"], super::APP_ID);
        let desktop = include_str!("../linux/main.desktop");
        assert!(desktop.lines().any(|l| l == format!("StartupWMClass={}", super::APP_ID)), "{desktop}");
    }

    #[test]
    fn the_window_icon_is_a_png_it_can_read() {
        let i = tauri::image::Image::from_bytes(super::WINDOW_ICON).expect("the icon");
        assert_eq!((i.width(), i.height()), (256, 256));
    }
}
