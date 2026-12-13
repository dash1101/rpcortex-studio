//! Where the start-up time goes. Off unless the environment has `RPC_STUDIO_TIMING`;
//! then every mark is a line on standard error with the milliseconds since the program
//! began, from here and from the page (web/js/startup.js).
//!
//! ```text
//! RPC_STUDIO_TIMING=1 rpc-studio
//! ```
//!
//! A person never sees it, and it sends nothing anywhere.

use std::sync::OnceLock;
use std::time::Instant;

static START: OnceLock<Instant> = OnceLock::new();
static ON: OnceLock<bool> = OnceLock::new();

/// The program has begun: the zero of every mark after it.
pub fn begin() {
    let _ = START.set(Instant::now());
    // The clock's own time too, so a launcher that noted when it started the program
    // can tell how long the program took to reach this point (loading it, linking it).
    if enabled() {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
        eprintln!("[timing] unix time at main: {now:.3}");
    }
}

pub fn enabled() -> bool {
    *ON.get_or_init(|| std::env::var_os("RPC_STUDIO_TIMING").is_some())
}

/// A line on standard error, when timing is on.
pub fn mark(what: &str) {
    if !enabled() {
        return;
    }
    let ms = START.get().map(|s| s.elapsed().as_secs_f64() * 1000.0).unwrap_or(0.0);
    eprintln!("[timing] {ms:9.1} ms  {what}");
}

/// A mark from the page. The name is cut and cleaned so nothing it sends can fake a line.
#[tauri::command]
pub fn startup_mark(name: String) {
    if enabled() {
        let clean: String = name.chars().filter(|c| !c.is_control()).take(60).collect();
        mark(&format!("page: {clean}"));
    }
}

/// Run `f`, and when timing is on say how long it took if it was worth saying.
pub fn timed<T>(what: &str, f: impl FnOnce() -> T) -> T {
    if !enabled() {
        return f();
    }
    let t = Instant::now();
    let r = f();
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    let th = std::thread::current();
    mark(&format!("{what} took {ms:.1} ms, on thread {}", th.name().unwrap_or("unnamed")));
    r
}
