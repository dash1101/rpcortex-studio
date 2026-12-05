//! The end-to-end check: the real app (same commands, capability and content
//! policy) opens web/test/desktop/e2e.html, which drives a real board through
//! js/tauriserial.js and reports in the URL fragment. Needs a display: run it
//! under xvfb-run on a machine without one.
//!
//!     RPC_TEST_PORT=/dev/ttyACM0 xvfb-run cargo run --example e2e
//!
//! With RPC_TEST_WIFI=1 it runs web/test/desktop/wifi-e2e.html instead: pairs the
//! board over that cable, then reaches it over Wi-Fi (SSH). The board must be on
//! Wi-Fi with its SSH server on. The key and pairings go in a folder of their own
//! (RPC_TEST_SSH_DIR, else one in the system's temporary folder), not the app's;
//! RPC_TEST_KEEP=1 leaves the key on the board, for `cargo test -- --ignored real_board`,
//! and for RPC_TEST_UI=1 next, which clicks through the Wi-Fi buttons in the real page
//! (web/test/desktop/ui-e2e.js): the pairing on Device, then Connect over Wi-Fi.

use std::time::{Duration, Instant};
use rpc_studio_lib::serial::percent_decode;
use tauri::Manager;

fn main() {
    let port = std::env::var("RPC_TEST_PORT").expect("RPC_TEST_PORT names the board's port");
    let port = std::fs::canonicalize(&port).map(|p| p.display().to_string()).unwrap_or(port);
    let wifi = std::env::var("RPC_TEST_WIFI").is_ok_and(|v| v == "1");
    let keep = std::env::var("RPC_TEST_KEEP").is_ok_and(|v| v == "1");
    let ui = std::env::var("RPC_TEST_UI").is_ok_and(|v| v == "1");
    let dir = std::env::var("RPC_TEST_SSH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("rpc-studio-e2e-wifi"));
    if wifi || ui {
        println!("Wi-Fi key and pairings in {}", dir.display());
    }
    rpc_studio_lib::builder_with(rpc_studio_lib::ssh::Wifi::at(dir))
        .setup(move |app| {
            let w = app.get_webview_window("main").expect("the main window");
            if ui {
                // The page itself, as it opens; the clicks are evaluated into it once it
                // has drawn (eval is the app's, so the page's content policy still holds
                // for everything the page does).
                let idle = std::env::var("RPC_TEST_IDLE").is_ok_and(|v| v == "1");
                let script = format!(
                    "window.__E2E_PORT__ = {:?};\nwindow.__E2E_IDLE__ = {idle};\n{}",
                    port,
                    include_str!("../../../web/test/desktop/ui-e2e.js")
                );
                let w2 = w.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(3));
                    let _ = w2.eval(&script);
                });
            } else {
                let mut url = w.url()?;
                url.set_path(if wifi { "/test/desktop/wifi-e2e.html" } else { "/test/desktop/e2e.html" });
                url.query_pairs_mut().clear().append_pair("port", &port);
                if keep {
                    url.query_pairs_mut().append_pair("keep", "1");
                }
                w.navigate(url)?;
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let start = Instant::now();
                loop {
                    std::thread::sleep(Duration::from_millis(250));
                    let url = handle.get_webview_window("main").and_then(|w| w.url().ok());
                    let frag = url.as_ref().and_then(|u| u.fragment()).unwrap_or("");
                    let title = percent_decode(frag);
                    if title.starts_with("e2e: PASS") || title.starts_with("e2e: FAIL") {
                        println!("{title}");
                        handle.exit(if title.starts_with("e2e: PASS") { 0 } else { 1 });
                        return;
                    }
                    if start.elapsed() > Duration::from_secs(if ui { 300 } else { 90 }) {
                        println!("e2e: TIMEOUT (at {})", url.map(|u| u.to_string()).unwrap_or_default());
                        handle.exit(2);
                        return;
                    }
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the app runs");
}
