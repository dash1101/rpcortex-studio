//! Letting the logged in account open the boards' serial ports on Linux, without
//! being in the dialout group.
//!
//! A udev rule that tags the boards' devices `uaccess` gives the account at the
//! keyboard (the one with the active seat) access to them at once, with no logging
//! out, and takes it away again when it leaves. The file goes in
//! /etc/udev/rules.d, which only root can write, so it is written through pkexec,
//! the way a desktop asks for a password: one prompt, for a script this file holds
//! in full. Nothing the page can send is part of it; the page only asks.
//!
//! The ids are the ones the boards use (rpctool/esp.py has the same):
//!   2e8a  Raspberry Pi: an RPCortex board, and any RP2 in BOOTSEL
//!   303a  Espressif: the ESP32-S3's own USB serial and JTAG port
//!   1a86  WCH: the CH343 USB serial chip on ESP32-S3 boards that have one

/// Where the rule goes. The number sorts it before 73-seat-late.rules, which is the
/// file that turns the tag into access.
pub const RULES_PATH: &str = "/etc/udev/rules.d/60-rpcortex.rules";

/// The USB vendors whose devices the rule covers, with what each is.
const VENDORS: [(&str, &str); 3] = [
    ("2e8a", "Raspberry Pi: RPCortex boards, and any Pico in BOOTSEL"),
    ("303a", "Espressif: the ESP32-S3's USB serial and JTAG port"),
    ("1a86", "WCH: the CH343 USB serial chip on ESP32-S3 boards"),
];

/// The rule file's text. Two rules a vendor: the USB device itself (BOOTSEL is not a
/// serial port, and picotool and esptool open it directly) and its serial ports, which
/// are children of it, so their vendor id is read from the parent (ATTRS, not ATTR).
pub fn rules_text() -> String {
    let mut s = String::from(
        "# RPCortex boards: the logged in account may open them, with no group needed.\n\
         # Written by RPC Studio (Fix access). Delete this file to undo it.\n",
    );
    for (id, what) in VENDORS {
        s.push_str(&format!("# {id}, {what}\n"));
        s.push_str(&format!("SUBSYSTEM==\"usb\", ENV{{DEVTYPE}}==\"usb_device\", ATTR{{idVendor}}==\"{id}\", TAG+=\"uaccess\"\n"));
        s.push_str(&format!("SUBSYSTEM==\"tty\", ATTRS{{idVendor}}==\"{id}\", TAG+=\"uaccess\"\n"));
    }
    s
}

/// What pkexec runs as root: a fixed script, whose only input is the rule text on its
/// standard input. It is written beside the real file under a name udev ignores, then
/// moved into place, so udev never reads half a file; then udev is told. Nothing in it
/// is built from anything the page sent.
const SCRIPT: &str = "set -e; umask 022; \
     cat > /etc/udev/rules.d/60-rpcortex.rules.tmp; \
     mv /etc/udev/rules.d/60-rpcortex.rules.tmp /etc/udev/rules.d/60-rpcortex.rules; \
     udevadm control --reload; \
     udevadm trigger --subsystem-match=usb --subsystem-match=tty";

/// What to say when pkexec cannot be used: the other way, which needs no tool.
const BY_HAND: &str = "Or add this account to the dialout group (uucp on some distributions) and log in again.";

/// How a pkexec run ended, in words. pkexec's own statuses: 126 when the person
/// dismissed the password window, 127 when they could not be authorized (a wrong
/// password, no right to, or no authentication agent running).
fn explain_exit(code: Option<i32>, stderr: &str) -> String {
    match code {
        Some(126) => "Cancelled: no password was given, so nothing was changed.".into(),
        Some(127) => format!(
            "Not allowed: pkexec could not get permission (no password window, or the wrong password). {BY_HAND}"
        ),
        Some(c) => format!("The setup script stopped with status {c}: {}", stderr.trim()),
        None => "The setup script was stopped before it finished.".into(),
    }
}

/// Install the rule through pkexec. Ok with a line to show when it is done.
pub fn install() -> Result<String, String> {
    install_with("pkexec")
}

/// install(), through `pkexec` or a stand-in for it (the tests').
fn install_with(pkexec: &str) -> Result<String, String> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    if !cfg!(target_os = "linux") {
        return Err("This is only needed on Linux.".into());
    }
    let mut child = match Command::new(pkexec)
        .args(["/bin/sh", "-c", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(format!("pkexec is not installed (it is part of polkit). Install it, then try again. {BY_HAND}"));
        }
        Err(e) => return Err(format!("pkexec could not be started: {e}")),
    };
    // A short write that fails is the script having stopped early; its status says why.
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(rules_text().as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok("Access is set up for the logged in account. Choose the device again.".into())
    } else {
        Err(explain_exit(out.status.code(), &String::from_utf8_lossy(&out.stderr)))
    }
}

/// The page's "Fix access" button. Runs where it cannot freeze the window: the
/// password window can stay open as long as the person likes.
#[tauri::command]
pub async fn fix_serial_access() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(install).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_vendor_has_both_rules_and_nothing_else_is_in_it() {
        let t = rules_text();
        for (id, _) in VENDORS {
            assert!(t.contains(&format!("SUBSYSTEM==\"usb\", ENV{{DEVTYPE}}==\"usb_device\", ATTR{{idVendor}}==\"{id}\", TAG+=\"uaccess\"")), "{id} usb");
            assert!(t.contains(&format!("SUBSYSTEM==\"tty\", ATTRS{{idVendor}}==\"{id}\", TAG+=\"uaccess\"")), "{id} tty");
        }
        let rules: Vec<&str> = t.lines().filter(|l| !l.starts_with('#')).collect();
        assert_eq!(rules.len(), 6);
        assert!(rules.iter().all(|l| l.ends_with("TAG+=\"uaccess\"")));
        assert!(t.ends_with('\n'));
    }

    #[test]
    fn the_script_is_fixed_and_names_only_the_one_file() {
        // The one file, and no placeholder anything could be pasted into.
        assert!(SCRIPT.contains(RULES_PATH));
        assert!(!SCRIPT.contains('$') && !SCRIPT.contains('{') && !SCRIPT.contains('`'));
        assert!(SCRIPT.contains("udevadm control --reload") && SCRIPT.contains("udevadm trigger"));
    }

    #[test]
    fn exits_are_explained() {
        assert!(explain_exit(Some(126), "").starts_with("Cancelled"));
        assert!(explain_exit(Some(127), "").contains("dialout"));
        assert!(explain_exit(Some(1), "boom\n").contains("status 1: boom"));
        assert!(explain_exit(None, "").contains("stopped"));
    }

    /// A stand-in for pkexec that records what it was given: the program and the fixed
    /// script as its arguments, the rules on its standard input, and nothing else.
    #[cfg(target_os = "linux")]
    fn fake_pkexec(dir: &std::path::Path, status: i32) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = dir.join("pkexec");
        std::fs::write(&p, format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > '{d}/args'\ncat > '{d}/stdin'\nexit {status}\n", d = dir.display())).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pkexec_gets_the_fixed_script_and_the_rules_on_stdin() {
        let d = std::env::temp_dir().join(format!("rpc-studio-pkexec-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let ok = install_with(fake_pkexec(&d, 0).to_str().unwrap());
        let args = std::fs::read_to_string(d.join("args")).unwrap();
        let stdin = std::fs::read_to_string(d.join("stdin")).unwrap();
        assert!(ok.is_ok(), "{ok:?}");
        assert_eq!(args, format!("/bin/sh\n-c\n{SCRIPT}\n"));
        assert_eq!(stdin, rules_text());
        // The person closing the password window, and being refused, and pkexec missing.
        let c = install_with(fake_pkexec(&d, 126).to_str().unwrap());
        assert!(c.unwrap_err().starts_with("Cancelled"));
        let r = install_with(fake_pkexec(&d, 127).to_str().unwrap());
        assert!(r.unwrap_err().starts_with("Not allowed"));
        let m = install_with(d.join("no-such-pkexec").to_str().unwrap());
        assert!(m.unwrap_err().starts_with("pkexec is not installed"));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The script's own work, run against a folder of the test's instead of
    /// /etc/udev/rules.d and stopped before it talks to udev: the file ends up there
    /// whole, readable by everyone, with no temporary file left behind.
    #[cfg(unix)]
    #[test]
    fn the_script_writes_the_file_whole() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("rpc-studio-script-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let script = SCRIPT.split("udevadm control").next().unwrap().replace("/etc/udev/rules.d", d.to_str().unwrap());
        let script = script.trim_end().trim_end_matches(';').to_string();
        let mut c = std::process::Command::new("/bin/sh").args(["-c", &script]).stdin(std::process::Stdio::piped()).spawn().unwrap();
        c.stdin.take().unwrap().write_all(rules_text().as_bytes()).unwrap();
        assert!(c.wait().unwrap().success());
        let f = d.join("60-rpcortex.rules");
        assert_eq!(std::fs::read_to_string(&f).unwrap(), rules_text());
        assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o644);
        assert!(!d.join("60-rpcortex.rules.tmp").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The rule file as udev reads it: `udevadm verify` (systemd 252 and later) parses
    /// it the way udevd does. A system without it skips this.
    #[test]
    fn udev_accepts_the_rules() {
        let Ok(v) = std::process::Command::new("udevadm").arg("--version").output() else { return };
        let ver: u32 = String::from_utf8_lossy(&v.stdout).split_whitespace().next().and_then(|n| n.parse().ok()).unwrap_or(0);
        if ver < 252 {
            return;
        }
        let f = std::env::temp_dir().join(format!("60-rpcortex-test-{}.rules", std::process::id()));
        std::fs::write(&f, rules_text()).unwrap();
        let o = std::process::Command::new("udevadm").arg("verify").arg(&f).output().unwrap();
        let _ = std::fs::remove_file(&f);
        assert!(o.status.success(), "{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
    }
}
