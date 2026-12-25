//! Windows: the account a process runs as, as its SID in text. In a file of its own because it
//! needs nothing but windows-sys, whose declarations can be type-checked on any system.

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: only ever made from a handle that was opened here.
        unsafe { CloseHandle(self.0) };
    }
}

/// The SID of the account that `process` runs as; None: this process.
pub fn of(process: Option<u32>) -> Option<String> {
    // SAFETY: every pointer is to something on this stack that outlives its call, each result is
    // checked before it is used, and each handle and the text are given back.
    unsafe {
        let p = match process {
            // The pseudo handle needs no closing; closing it does nothing.
            None => Handle(GetCurrentProcess()),
            Some(id) => {
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id);
                if h.is_null() {
                    return None;
                }
                Handle(h)
            }
        };
        let mut t: HANDLE = std::ptr::null_mut();
        if OpenProcessToken(p.0, TOKEN_QUERY, &mut t) == 0 {
            return None;
        }
        let t = Handle(t);
        // u64s, so that TOKEN_USER is aligned. A SID is at most 68 bytes.
        let (mut buf, mut used) = ([0u64; 32], 0u32);
        if GetTokenInformation(t.0, TokenUser, buf.as_mut_ptr().cast(), std::mem::size_of_val(&buf) as u32, &mut used) == 0 {
            return None;
        }
        let user = &*buf.as_ptr().cast::<TOKEN_USER>();
        let mut text: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 || text.is_null() {
            return None;
        }
        let long = (0..256).take_while(|i| *text.add(*i) != 0).count();
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, long));
        LocalFree(text.cast());
        Some(s)
    }
}
