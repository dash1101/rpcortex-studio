//! Windows: Dot's named pipe, `\\.\pipe\phylax-dot-<the account's SID>`. Written, never read.
//!
//! NEVER RUN: written from Dot's PROTOCOL.md and the Windows documentation on a computer
//! without Windows. Dot's own end of the pipe did not exist yet either.

use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, IntoRawHandle};
use tokio::net::windows::named_pipe::NamedPipeClient;
use windows_sys::Win32::Foundation::GENERIC_WRITE;
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OVERLAPPED, FILE_READ_ATTRIBUTES, SECURITY_ANONYMOUS};
use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;

use super::sid;

/// This account's SID, as text.
pub fn me() -> String {
    sid::of(None).unwrap_or_default()
}

pub fn place() -> Option<std::path::PathBuf> {
    let me = me();
    (!me.is_empty()).then(|| format!(r"\\.\pipe\phylax-dot-{me}").into())
}

/// A connection to the pipe at `at`, if the program that made it runs as `me`. That program
/// learns nothing about this one: it may not act in its name (SECURITY_ANONYMOUS).
pub async fn connect(at: &std::path::Path, me: String) -> Option<NamedPipeClient> {
    let f = std::fs::OpenOptions::new()
        .access_mode(GENERIC_WRITE | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OVERLAPPED)
        .security_qos_flags(SECURITY_ANONYMOUS)
        .open(at)
        .ok()?;
    let mut process = 0;
    // SAFETY: the handle is open for as long as `f` is, and `process` outlives the call.
    if unsafe { GetNamedPipeServerProcessId(f.as_raw_handle() as _, &mut process) } == 0 {
        return None;
    }
    if me.is_empty() || sid::of(Some(process))? != me {
        return None;
    }
    // SAFETY: a pipe opened just above for overlapped use, handed over and used by nobody else.
    unsafe { NamedPipeClient::from_raw_handle(f.into_raw_handle()) }.ok()
}
