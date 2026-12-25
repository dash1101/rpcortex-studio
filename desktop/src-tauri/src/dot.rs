//! Telling Dot, the cat that lives on the desktop, that a device came or went, so that he can
//! light up and hop onto this window. He is a program of his own; the setting "Tell Dot about my
//! devices" (`tell_dot`) is on unless switched off, and without him nothing here does anything.
//!
//! He hears the kind of device, there or gone, and where this window is. Only over a socket or
//! named pipe of the same account on this computer, never over a network. dot/talk.rs has the
//! rest: what is said, and that nothing ever waits for him.

#[cfg(windows)]
mod pipe;
#[cfg(windows)]
mod sid;
#[cfg(unix)]
mod socket;
pub mod talk;

#[cfg(windows)]
use pipe as way;
#[cfg(unix)]
use socket as way;

use std::path::PathBuf;
use std::sync::Once;
use talk::{Kind, Rect, State};
use tokio::sync::watch;

/// The Windows pipe can only be written: an empty line this often shows whether he is still there.
const NUDGE: Option<std::time::Duration> = if cfg!(windows) { Some(std::time::Duration::from_secs(5)) } else { None };

pub struct Dot {
    /// Where he listens; None: he cannot be here.
    place: Option<PathBuf>,
    state: watch::Sender<State>,
    started: Once,
}

impl Default for Dot {
    fn default() -> Dot {
        Dot::at(way::place())
    }
}

impl Dot {
    pub fn at(place: Option<PathBuf>) -> Dot {
        Dot { place, state: watch::Sender::new(State::default()), started: Once::new() }
    }

    /// The checks (examples/) meet only a Dot of their own, never the one on this desktop.
    pub fn for_checks() -> Dot {
        Dot::at(std::env::var_os("RPC_TEST_DOT").map(PathBuf::from))
    }

    /// Change the present state. The task that says it starts with the first device.
    fn set(&self, change: impl FnOnce(&mut State)) {
        self.state.send_if_modified(|s| {
            let was = *s;
            change(s);
            *s != was
        });
        if let Some(place) = self.place.clone().filter(|_| self.state.borrow().device.is_some()) {
            self.started.call_once(|| {
                let state = self.state.subscribe();
                tauri::async_runtime::spawn(async move { talk::run(state, || way::connect(&place, way::me()), NUDGE).await });
            });
        }
    }

    /// No device, whatever was there: the page starts over.
    pub fn nothing(&self) {
        self.set(|s| s.device = None);
    }

    /// Is he running? A connection that says nothing, which shows nothing on his side.
    async fn here(&self) -> bool {
        match &self.place {
            Some(p) => matches!(tokio::time::timeout(talk::LIMIT, way::connect(p, way::me())).await, Ok(Some(_))),
            None => false,
        }
    }
}

/// The window's outer frame: pixels, or points on a Mac, which is what Dot counts in there.
/// None while it is minimized and on Wayland, which does not say where a window is.
fn frame<R: tauri::Runtime>(w: &tauri::Window<R>) -> Option<Rect> {
    #[cfg(target_os = "linux")]
    {
        use glib::prelude::ObjectExt;
        if gdk::Display::default().is_none_or(|d| d.type_().name() != "GdkX11Display") {
            return None;
        }
    }
    if w.is_minimized().unwrap_or(true) {
        return None;
    }
    let (at, size) = (w.outer_position().ok()?, w.outer_size().ok()?);
    let one = if cfg!(target_os = "macos") { w.scale_factor().ok().filter(|f| *f > 0.0)? } else { 1.0 };
    let n = |v: f64| (v / one).round() as i32;
    let r = Rect { x: n(at.x.into()), y: n(at.y.into()), w: n(size.width.into()), h: n(size.height.into()) };
    let fits = r.x.abs() < 100_000 && r.y.abs() < 100_000 && (1..100_000).contains(&r.w) && (1..100_000).contains(&r.h);
    fits.then_some(r)
}

/// The window was moved or resized. Said only while a device is there, and at talk.rs's pace.
pub fn window_event<R: tauri::Runtime>(w: &tauri::Window<R>, e: &tauri::WindowEvent) {
    use tauri::{Manager, WindowEvent::*};
    if matches!(e, Moved(_) | Resized(_) | ScaleFactorChanged { .. }) {
        let dot = w.state::<Dot>();
        if dot.state.borrow().device.is_some() {
            let window = frame(w);
            dot.set(|s| s.window = window);
        }
    }
}

/// The page: this kind of device is connected, or none is. Not async, so that two quick calls
/// stay in order; it only changes the present state and returns. The setting is read here, so
/// with it off nothing is said whatever the page does.
#[tauri::command]
pub fn dot_device(window: tauri::Window, dot: tauri::State<'_, Dot>, settings: tauri::State<'_, crate::config::Settings>, kind: Option<Kind>) {
    let on = kind.is_some() && settings.read_key("tell_dot").and_then(|v| v.as_bool()).unwrap_or(true);
    let device = kind.filter(|_| on);
    let at = device.and_then(|_| frame(&window));
    dot.set(|s| *s = State { device, window: at });
}

/// Whether Dot is running, for the one line about it in Settings.
#[tauri::command]
pub async fn dot_here(dot: tauri::State<'_, Dot>) -> Result<bool, String> {
    Ok(dot.here().await)
}

#[cfg(all(test, unix))]
mod tests;
