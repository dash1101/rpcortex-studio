//! What is said to Dot, and when. Nothing of Tauri in here, so the tests run it by itself.
//!
//! The protocol is Dot's (his PROTOCOL.md): lines of `DOT/1 <what> <word>=<value>...`, one way.
//! This side holds one connection while a device is connected in Studio and none otherwise:
//!
//! ```text
//! DOT/1 connected kind=d2 window=100,60,1200,800
//! DOT/1 update window=140,60,1200,800
//! DOT/1 gone kind=d2
//! ```
//!
//! A line is made here from fixed words and four numbers. There is no place in it for a
//! name, a serial number, an address or anything else, whatever the page sends.
//!
//! Nothing waits for Dot. The rest of the app only changes the present state (`State`, in a
//! watch channel) and goes on; the task in `run` says the newest one. What changes faster than
//! `PACE` is said once, as it was at the end. Dot may be missing, stuck, or talk rubbish: every
//! step has a time limit, what he sends is thrown away, and nothing is reported.

use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;
use tokio::time::{sleep, timeout};

/// At least this long between two messages: five a second at most (he takes twenty).
pub const PACE: Duration = Duration::from_millis(200);
/// Dot is not there, or hung up: this long until the next try. Only while a device is connected.
pub const AGAIN: Duration = Duration::from_secs(3);
/// Opening the connection, or writing one line, may take this long.
pub const LIMIT: Duration = Duration::from_millis(500);
/// He has nothing to say to us. More bytes than this in one connection ends it.
pub const RUBBISH: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    D1,
    D2,
    /// Another board with RPCortex.
    RPCortex,
    /// Not known, or not known yet.
    Other,
}

impl Kind {
    fn word(self) -> &'static str {
        match self {
            Kind::D1 => "d1",
            Kind::D2 => "d2",
            Kind::RPCortex => "rpcortex",
            Kind::Other => "other",
        }
    }
}

/// The window's frame on the screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// How things are now. `window` is None when the system does not say (Wayland, or minimized).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct State {
    pub device: Option<Kind>,
    pub window: Option<Rect>,
}

fn with_window(mut line: String, window: Option<Rect>) -> String {
    if let Some(r) = window {
        line += &format!(" window={},{},{},{}", r.x, r.y, r.w, r.h);
    }
    line + "\n"
}

/// The line that takes him from what he was told to how it is now, if there is one to say.
pub fn line(told: State, now: State) -> Option<String> {
    let window = now.window.or(told.window);
    match (told.device, now.device) {
        (None, None) => None,
        (Some(k), None) => Some(format!("DOT/1 gone kind={}\n", k.word())),
        // The kind is often known a moment after the connection: said again, it replaces the first.
        (was, Some(k)) if was != Some(k) => Some(with_window(format!("DOT/1 connected kind={}", k.word()), window)),
        _ if window != told.window => Some(with_window("DOT/1 update".into(), window)),
        _ => None,
    }
}

/// How a connection to him ended.
#[derive(Debug, PartialEq, Eq)]
pub enum End {
    /// The device is gone, and he was told.
    Gone,
    /// He hung up, is stuck, or talks: try again later.
    His,
    /// Studio is closing.
    Closing,
}

/// One connection, from the present state until the device is gone. `nudge`: how often to say
/// an empty `update`, for a connection that can only be written (the Windows pipe), where that
/// is the one way to notice that he left.
pub async fn talk<S: AsyncRead + AsyncWrite + Unpin>(stream: S, state: &mut watch::Receiver<State>, nudge: Option<Duration>) -> End {
    let (mut from, mut to) = tokio::io::split(stream);
    let (mut told, mut heard, mut buf) = (State::default(), 0usize, [0u8; 256]);
    let mut say = None;
    loop {
        let now = *state.borrow_and_update();
        if let Some(l) = line(told, now).or(say.take()) {
            if !matches!(timeout(LIMIT, to.write_all(l.as_bytes())).await, Ok(Ok(()))) {
                return End::His;
            }
        }
        if now.device.is_none() {
            return End::Gone;
        }
        told = State { device: now.device, window: now.window.or(told.window) };
        sleep(PACE).await;
        loop {
            tokio::select! {
                c = state.changed() => match c {
                    Ok(()) => break,
                    Err(_) => return End::Closing,
                },
                n = from.read(&mut buf), if nudge.is_none() => match n {
                    Ok(n) if n > 0 && heard + n <= RUBBISH => heard += n,
                    _ => return End::His,
                },
                _ = sleep(nudge.unwrap_or(AGAIN)), if nudge.is_some() => {
                    say = Some("DOT/1 update\n".to_string());
                    break;
                }
            }
        }
    }
}

/// The task: says the state to whoever `connect` reaches, for as long as Studio runs.
pub async fn run<S, F, C>(mut state: watch::Receiver<State>, connect: C, nudge: Option<Duration>)
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: std::future::Future<Output = Option<S>>,
    C: Fn() -> F,
{
    loop {
        if state.borrow_and_update().device.is_none() {
            if state.changed().await.is_err() {
                return;
            }
            continue;
        }
        let end = match timeout(LIMIT, connect()).await {
            Ok(Some(s)) => talk(s, &mut state, nudge).await,
            _ => End::His,
        };
        match end {
            End::Gone => {}
            End::His => sleep(AGAIN).await,
            End::Closing => return,
        }
    }
}
