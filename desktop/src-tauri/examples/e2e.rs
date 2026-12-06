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
//!
//! With RPC_TEST_NET=host it needs no cable: it runs web/test/desktop/netpair-e2e.js
//! in the real page, which finds the boards on the network, pairs the one at that
//! address through the dialog (account RPC_TEST_USER, password RPC_TEST_PASSWORD,
//! which reaches the page through eval and never a URL), connects with the key, runs
//! a command, and takes the key off the board again. The settings file is one of
//! its own, in the same folder as the key.
//!
//!     RPC_TEST_NET=10.1.1.17 RPC_TEST_USER=dash RPC_TEST_PASSWORD=... xvfb-run cargo run --example e2e

use std::time::{Duration, Instant};
use rpc_studio_lib::serial::percent_decode;
use tauri::Manager;

fn main() {
    let net = std::env::var("RPC_TEST_NET").ok().filter(|h| !h.is_empty());
    let port = match &net {
        Some(_) => String::new(),
        None => std::env::var("RPC_TEST_PORT").expect("RPC_TEST_PORT names the board's port (or RPC_TEST_NET an address)"),
    };
    let port = std::fs::canonicalize(&port).map(|p| p.display().to_string()).unwrap_or(port);
    let wifi = std::env::var("RPC_TEST_WIFI").is_ok_and(|v| v == "1");
    let keep = std::env::var("RPC_TEST_KEEP").is_ok_and(|v| v == "1");
    let ui = std::env::var("RPC_TEST_UI").is_ok_and(|v| v == "1");
    let dir = std::env::var("RPC_TEST_SSH_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join("rpc-studio-e2e-wifi"));
    if wifi || ui || net.is_some() {
        println!("Wi-Fi key and pairings in {}", dir.display());
    }
    // Settings of its own. Reconnecting at start is on only for the network run, which
    // checks it: the window shares the real app's web storage, and with it the board
    // used last.
    let cfg = dir.join("rpc-tui").join("config.json");
    let _ = std::fs::create_dir_all(cfg.parent().unwrap());
    let _ = std::fs::write(&cfg, format!("{{\"reconnect\": {}}}\n", net.is_some()));
    let settings = rpc_studio_lib::config::Settings::at(cfg);
    // The network run reloads the page to see it reconnect by itself, so its script
    // is evaluated at every load (it knows which part it is in).
    let net_script = net.as_ref().map(|host| {
        let user = std::env::var("RPC_TEST_USER").unwrap_or_else(|_| "dash".into());
        let password = std::env::var("RPC_TEST_PASSWORD").expect("RPC_TEST_PASSWORD, the account's password");
        format!(
            "window.__E2E_NET__ = {{ host: {host:?}, user: {user:?}, password: {password:?} }};\n{}",
            include_str!("../../../web/test/desktop/netpair-e2e.js")
        )
    });
    let mut builder = rpc_studio_lib::builder_at(rpc_studio_lib::ssh::Wifi::at(dir), settings);
    if let Some(script) = net_script {
        builder = builder.on_page_load(move |w, p| {
            rpc_studio_lib::page_loaded(w, p);
            if p.event() == tauri::webview::PageLoadEvent::Finished {
                let _ = w.eval(&script);
            }
        });
    }
    builder
        .setup(move |app| {
            let w = app.get_webview_window("main").expect("the main window");
            let ui = ui || net.is_some();
            if net.is_some() {
                // evaluated at each page load, above
            } else if ui {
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
