//! Linux and macOS: Dot's socket, a file in a folder that is this account's alone.

use std::path::{Path, PathBuf};
use tokio::net::UnixStream;

/// Where his socket is, if this computer can have one. Never made here.
pub fn place() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    let dir = PathBuf::from(std::env::var_os("HOME").filter(|v| !v.is_empty())?).join("Library/Application Support/Phylax Dot");
    #[cfg(not(target_os = "macos"))]
    let dir = PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty())?);
    dir.is_absolute().then(|| dir.join("phylax-dot.sock"))
}

/// This account's number.
pub fn me() -> u32 {
    // SAFETY: getuid takes nothing and cannot fail.
    unsafe { libc::getuid() }
}

/// A connection to the program at `at`, if it runs as `uid`. The system says who it is
/// (SO_PEERCRED, getpeereid), before a byte is written. Never blocks: a listener whose queue is
/// full is an error at once.
pub async fn connect(at: &Path, uid: u32) -> Option<UnixStream> {
    let s = UnixStream::connect(at).await.ok()?;
    (s.peer_cred().ok()?.uid() == uid).then_some(s)
}
