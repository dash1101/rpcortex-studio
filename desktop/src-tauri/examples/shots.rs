//! Screenshots of the real app, for checking how a change looks: opens the app,
//! shows each pane in turn (clicking its tab, as a person would) and grabs the
//! screen with ffmpeg. Needs a display and ffmpeg; under xvfb-run, the window is
//! the whole screen.
//!
//!     RPC_SHOTS=/tmp/shot RPC_SHOT_PANES=home,connect,settings \
//!       xvfb-run -s "-screen 0 1200x800x24" cargo run --example shots
//!
//! The settings file and the Wi-Fi key live in a folder of the check's own
//! (RPC_SHOT_DIR, else one in the system's temporary folder), never the real ones;
//! RPC_SHOT_CONFIG, if set, is written there as the settings file first.
//! RPC_SHOT_THEME picks a theme first (tui, paper, ...); RPC_SHOT_JS is evaluated
//! in the page before the first pane (to open a dialog, say); RPC_SHOT_WIDTH and
//! RPC_SHOT_HEIGHT resize the window (a phone-width check). Writes
//! <RPC_SHOTS>-<pane>.png for each pane.

use std::time::Duration;
use tauri::Manager;

fn main() {
    let out = std::env::var("RPC_SHOTS").unwrap_or_else(|_| "/tmp/rpc-studio-shot".into());
    let panes: Vec<String> = std::env::var("RPC_SHOT_PANES")
        .unwrap_or_else(|_| "home,connect".into())
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let theme = std::env::var("RPC_SHOT_THEME").ok();
    let js = std::env::var("RPC_SHOT_JS").ok();
    let size = match (std::env::var("RPC_SHOT_WIDTH"), std::env::var("RPC_SHOT_HEIGHT")) {
        (Ok(w), Ok(h)) => w.parse::<f64>().ok().zip(h.parse::<f64>().ok()),
        _ => None,
    };
    let dir = std::env::var("RPC_SHOT_DIR").map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("rpc-studio-shots"));
    let cfg = dir.join("rpc-tui").join("config.json");
    // Not reconnecting at start unless the config asks: the window shares the real
    // app's web storage, and with it the board used last.
    let mut c: serde_json::Value = std::env::var("RPC_SHOT_CONFIG").ok().and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if c.get("reconnect").is_none() {
        c["reconnect"] = serde_json::json!(false);
    }
    let _ = std::fs::create_dir_all(cfg.parent().unwrap());
    let _ = std::fs::write(&cfg, c.to_string());
    rpc_studio_lib::builder_at(rpc_studio_lib::ssh::Wifi::at(dir.join("wifi")), rpc_studio_lib::config::Settings::at(cfg))
        .setup(move |app| {
            let w = app.get_webview_window("main").expect("the main window");
            if let Some((wd, ht)) = size {
                let _ = w.set_min_size(None::<tauri::LogicalSize<f64>>);
                let _ = w.set_size(tauri::LogicalSize::new(wd, ht));
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(4));
                let w = handle.get_webview_window("main").expect("the main window");
                if let Some(t) = &theme {
                    let _ = w.eval(&format!("try {{ document.documentElement.dataset.theme = {t:?}; }} catch (e) {{}}"));
                }
                if let Some(j) = &js {
                    let _ = w.eval(j);
                }
                for p in &panes {
                    let _ = w.eval(&format!(
                        "(document.querySelector('.tabs [data-pane=\"{p}\"]') || {{ click() {{}} }}).click()"
                    ));
                    std::thread::sleep(Duration::from_millis(1800));
                    let file = format!("{out}-{p}.png");
                    let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":99".into());
                    let ok = std::process::Command::new("ffmpeg")
                        .args(["-loglevel", "error", "-y", "-f", "x11grab", "-i", &display, "-frames:v", "1", &file])
                        .status()
                        .is_ok_and(|s| s.success());
                    println!("{} {file}", if ok { "wrote" } else { "FAILED" });
                }
                handle.exit(0);
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("RPC Studio could not start");
}
