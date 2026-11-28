//! The end-to-end check: the real app (same commands, capability and content
//! policy) opens web/test/desktop/e2e.html, which drives a real board through
//! js/tauriserial.js and reports in the URL fragment. Needs a display: run it
//! under xvfb-run on a machine without one.
//!
//!     RPC_TEST_PORT=/dev/ttyACM0 xvfb-run cargo run --example e2e

use std::time::{Duration, Instant};
use rpc_studio_lib::serial::percent_decode;
use tauri::Manager;

fn main() {
    let port = std::env::var("RPC_TEST_PORT").expect("RPC_TEST_PORT names the board's port");
    let port = std::fs::canonicalize(&port).map(|p| p.display().to_string()).unwrap_or(port);
    rpc_studio_lib::builder()
        .setup(move |app| {
            let w = app.get_webview_window("main").expect("the main window");
            let mut url = w.url()?;
            url.set_path("/test/desktop/e2e.html");
            url.query_pairs_mut().clear().append_pair("port", &port);
            w.navigate(url)?;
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
                    if start.elapsed() > Duration::from_secs(90) {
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
