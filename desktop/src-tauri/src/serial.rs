//! Serial ports for the page, in the shape js/tauriserial.js turns into Web Serial's.
//!
//! One reader thread per open port hands bytes to the page as they arrive; writes
//! go straight to the port. The page names a port by the path `serial_list`
//! returned and may open nothing else: `serial_open` refuses any path the system
//! does not list as a serial port, so the page cannot open arbitrary files.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use serde::Serialize;
use serialport::{SerialPort, SerialPortType};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};

/// How many ports may be open at once: the page uses one, plus a BOOTSEL reset.
const OPEN_MAX: usize = 8;
/// The largest single write the page may send. Link mode sends far less.
const WRITE_MAX: usize = 1024 * 1024;
/// How long the reader waits before looking at the stop flag again.
const READ_POLL: Duration = Duration::from_millis(50);
/// How long a write may wait for a device that is not reading.
const WRITE_WAIT: Duration = Duration::from_secs(5);

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct PortInfo {
    pub path: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    pub serial: Option<String>,
    pub product: Option<String>,
    pub manufacturer: Option<String>,
}

pub fn list() -> Vec<PortInfo> {
    let mut out: Vec<PortInfo> = serialport::available_ports()
        .unwrap_or_default()
        .into_iter()
        .map(|p| match p.port_type {
            SerialPortType::UsbPort(u) => PortInfo {
                path: p.port_name,
                vid: Some(u.vid),
                pid: Some(u.pid),
                serial: u.serial_number,
                product: u.product,
                manufacturer: u.manufacturer,
            },
            _ => PortInfo { path: p.port_name, vid: None, pid: None, serial: None, product: None, manufacturer: None },
        })
        .collect();
    // macOS lists each port twice, as /dev/tty.* and /dev/cu.*: the cu one is the
    // one to open (it does not wait for a carrier).
    if cfg!(target_os = "macos") {
        out.retain(|p| !p.path.starts_with("/dev/tty."));
    }
    out
}

/// An open port: the writing handle, and the reader thread with its stop flag.
pub struct Session {
    port: Mutex<Box<dyn SerialPort>>,
    stop: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
}

impl Session {
    /// Start reading `port`. `on_data` gets every chunk as it arrives; `on_end`
    /// is called once if the port goes away (unplugged, or the board restarted),
    /// and never after `close`.
    pub fn start(
        mut port: Box<dyn SerialPort>,
        on_data: impl Fn(&[u8]) + Send + 'static,
        on_end: impl Fn(String) + Send + 'static,
    ) -> std::io::Result<Session> {
        port.set_timeout(WRITE_WAIT)?;
        let mut rd = port.try_clone()?;
        rd.set_timeout(READ_POLL)?;
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let reader = std::thread::Builder::new().name("serial-read".into()).spawn(move || {
            let mut buf = vec![0u8; 16384];
            loop {
                if flag.load(Ordering::Acquire) {
                    return;
                }
                match rd.read(&mut buf) {
                    Ok(0) => {
                        if !flag.load(Ordering::Acquire) {
                            on_end("the device disconnected".into());
                        }
                        return;
                    }
                    Ok(n) => on_data(&buf[..n]),
                    Err(e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::Interrupted => {}
                    Err(e) => {
                        if !flag.load(Ordering::Acquire) {
                            on_end(format!("the device disconnected ({e})"));
                        }
                        return;
                    }
                }
            }
        })?;
        Ok(Session { port: Mutex::new(port), stop, reader: Some(reader) })
    }

    pub fn write(&self, data: &[u8]) -> std::io::Result<()> {
        let mut p = self.port.lock().unwrap_or_else(|e| e.into_inner());
        p.write_all(data)?;
        p.flush()
    }

    pub fn signals(&self, dtr: Option<bool>, rts: Option<bool>) -> serialport::Result<()> {
        let mut p = self.port.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(v) = dtr {
            p.write_data_terminal_ready(v)?;
        }
        if let Some(v) = rts {
            p.write_request_to_send(v)?;
        }
        Ok(())
    }

    /// Stop the reader and wait for it, so the port is really closed when this returns.
    pub fn close(mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.reader.take() {
            let _ = t.join();
        }
    }
}

#[derive(Default)]
pub struct Ports {
    next: AtomicU32,
    open: Mutex<HashMap<u32, Arc<Session>>>,
}

impl Ports {
    fn get(&self, id: u32) -> Result<Arc<Session>, String> {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned().ok_or_else(|| "the port is closed".into())
    }
}

/// What the page is told when the system will not open a port. On Linux and macOS a
/// refusal for lack of permission (an account outside the dialout group) starts with
/// "permission denied", which the page tells apart from a port another program holds
/// (web/js/porterror.js). On Windows "access denied" is how a COM port held by another
/// program fails, so it is left to read as busy.
fn open_error(e: serialport::Error) -> String {
    #[cfg(unix)]
    if matches!(e.kind, serialport::ErrorKind::Io(ErrorKind::PermissionDenied)) {
        return format!("permission denied: {}", e.description);
    }
    e.to_string()
}

/// `async`: a command that is a plain fn runs on the main thread, the one that draws
/// the window, and the page asks for this list every second and a half. Listing ports
/// reads sysfs on Linux and walks the device registry on Windows, which can take far
/// longer than the two milliseconds it takes with a dozen ports on Linux.
#[tauri::command(async)]
pub fn serial_list() -> Vec<PortInfo> {
    crate::timing::timed("serial_list", list)
}

#[tauri::command]
pub fn serial_open(
    ports: tauri::State<'_, Ports>,
    path: String,
    baud: u32,
    on_data: Channel<InvokeResponseBody>,
    on_state: Channel<String>,
) -> Result<u32, String> {
    if !list().iter().any(|p| p.path == path) {
        return Err(format!("{path} is not a serial port"));
    }
    if !(300..=4_000_000).contains(&baud) {
        return Err("unsupported baud rate".into());
    }
    if ports.open.lock().unwrap_or_else(|e| e.into_inner()).len() >= OPEN_MAX {
        return Err("too many ports open".into());
    }
    let port = serialport::new(&path, baud).timeout(WRITE_WAIT).open().map_err(open_error)?;
    let session = Session::start(
        port,
        move |b| {
            let _ = on_data.send(InvokeResponseBody::Raw(b.to_vec()));
        },
        move |why| {
            let _ = on_state.send(why);
        },
    )
    .map_err(|e| e.to_string())?;
    let id = ports.next.fetch_add(1, Ordering::Relaxed);
    ports.open.lock().unwrap_or_else(|e| e.into_inner()).insert(id, Arc::new(session));
    Ok(id)
}

/// The bytes are the request body itself (no JSON); the port id is the x-port header.
#[tauri::command]
pub fn serial_write(ports: tauri::State<'_, Ports>, request: Request<'_>) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-port")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("no port named")?;
    let data = match request.body() {
        InvokeBody::Raw(b) => b,
        _ => return Err("expected bytes".into()),
    };
    if data.len() > WRITE_MAX {
        return Err("write too large".into());
    }
    ports.get(id)?.write(data).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn serial_signals(ports: tauri::State<'_, Ports>, id: u32, dtr: Option<bool>, rts: Option<bool>) -> Result<(), String> {
    ports.get(id)?.signals(dtr, rts).map_err(|e| e.to_string())
}

impl Ports {
    /// Close every port: the page that opened them has gone (reloaded or closed), and
    /// a port left open would turn the new page away from it.
    pub fn close_all(&self) {
        let ids: Vec<u32> = self.open.lock().unwrap_or_else(|e| e.into_inner()).keys().copied().collect();
        for id in ids {
            close_one(self, id);
        }
    }
}

#[tauri::command]
pub fn serial_close(ports: tauri::State<'_, Ports>, id: u32) -> Result<(), String> {
    close_one(&ports, id);
    Ok(())
}

fn close_one(ports: &Ports, id: u32) {
    let s = ports.open.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    if let Some(s) = s {
        // Another command may still hold it for a moment (a write in progress);
        // the last holder closes it.
        match Arc::try_unwrap(s) {
            Ok(s) => s.close(),
            Err(s) => s.stop.store(true, Ordering::Release),
        }
    }
}

/// %XX escapes back to bytes (the file name travels in a header, which must be ASCII).
pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The name the Save dialog suggests: the last path part only, no control
/// characters or separators, never empty, "." or "..". The person still picks
/// the folder, and can change the name.
pub fn safe_file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let clean: String = last
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(120)
        .collect();
    let clean = clean.trim().trim_start_matches('.').to_string();
    if clean.is_empty() { "download".into() } else { clean }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    #[test]
    fn names() {
        assert_eq!(safe_file_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_file_name("C:\\x\\..\\boot.ini"), "boot.ini");
        assert_eq!(safe_file_name(".."), "download");
        assert_eq!(safe_file_name(""), "download");
        assert_eq!(safe_file_name(".bashrc"), "bashrc");
        assert_eq!(safe_file_name("a\u{0}b\nc.txt"), "abc.txt");
        assert_eq!(safe_file_name("RPCortex-v2.0.736-pico2_w.uf2"), "RPCortex-v2.0.736-pico2_w.uf2");
        assert_eq!(safe_file_name(&"x".repeat(500)).len(), 120);
    }

    /// A device node this account may not open (an account outside the dialout group
    /// meets exactly this) is reported as permission denied, not as busy.
    #[cfg(unix)]
    #[test]
    fn a_port_without_permission_says_so() {
        use std::os::unix::fs::PermissionsExt;
        let f = std::env::temp_dir().join(format!("rpc-studio-noaccess-{}", std::process::id()));
        std::fs::write(&f, b"").unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root opens anything: there is nothing to check for that account.
        let can = std::fs::File::open(&f).is_ok();
        let r = serialport::new(f.to_str().unwrap(), 115200).open();
        let _ = std::fs::remove_file(&f);
        if can {
            return;
        }
        let Err(e) = r else { panic!("opened a file with no permissions") };
        let text = open_error(e);
        assert!(text.starts_with("permission denied:"), "{text}");
        assert!(!text.to_lowercase().contains("busy"), "{text}");
    }

    #[test]
    fn decode() {
        assert_eq!(percent_decode("caf%C3%A9.txt"), "café.txt");
        assert_eq!(percent_decode("a%2Fb"), "a/b");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz%4"), "%zz%4");
        assert_eq!(percent_decode("plain"), "plain");
    }

    /// A pseudo-terminal pair stands in for a device: bytes written to one end
    /// arrive at the page's sink, the page's writes arrive at the other end, and
    /// closing stops the reader without reporting the port as lost.
    ///
    /// Linux only. On macOS a pty pair from the serialport crate refuses to have
    /// flow control set ("Not a typewriter") and the transfer below then stalls
    /// (CI on macOS hung on it twice); the reader it tests is the same code there.
    #[cfg(target_os = "linux")]
    #[test]
    fn round_trip_over_a_pty() {
        let (mut dev, mut host) = serialport::TTYPort::pair().expect("pty pair");
        // A pseudo-terminal on macOS starts with XON/XOFF on, and 0x13 in the data
        // stopped its output for good (CI hung for six hours). Flow control is
        // turned off where the system allows it (macOS refuses on a pty: "Not a
        // typewriter"), and the data below leaves out 0x11 and 0x13 either way.
        let _ = dev.set_flow_control(serialport::FlowControl::None);
        let _ = host.set_flow_control(serialport::FlowControl::None);
        dev.set_timeout(Duration::from_secs(2)).unwrap();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let (etx, erx) = mpsc::channel::<String>();
        let s = Session::start(Box::new(host), move |b| { let _ = tx.send(b.to_vec()); }, move |w| { let _ = etx.send(w); }).unwrap();

        // Device to page, in more than one read's worth. Written from its own thread,
        // so a write that cannot finish fails the test below instead of hanging it.
        let big: Vec<u8> = (0..40000u32).map(|i| (i % 251) as u8).filter(|b| *b != 0x11 && *b != 0x13).collect();
        let mut writer = dev.try_clone_native().unwrap();
        let data = big.clone();
        std::thread::spawn(move || { let _ = writer.write_all(&data); });
        let mut got = Vec::new();
        while got.len() < big.len() {
            got.extend(rx.recv_timeout(Duration::from_secs(5)).expect("bytes from the device"));
        }
        assert_eq!(got, big);

        // Page to device.
        s.write(b"ver\r").unwrap();
        let mut buf = [0u8; 4];
        dev.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"ver\r");

        s.close();
        assert!(erx.recv_timeout(Duration::from_millis(300)).is_err(), "closing is not a lost port");
    }

    /// The device end going away is reported once, as a lost port.
    #[cfg(unix)]
    #[test]
    fn lost_port_is_reported() {
        let (dev, host) = serialport::TTYPort::pair().expect("pty pair");
        let (etx, erx) = mpsc::channel::<String>();
        let s = Session::start(Box::new(host), |_| {}, move |w| etx.send(w).unwrap()).unwrap();
        drop(dev);
        let why = erx.recv_timeout(Duration::from_secs(3)).expect("the loss is reported");
        assert!(why.contains("disconnected"), "{why}");
        s.close();
    }

    /// Opening the board's port at 1200 baud and closing it restarts it into BOOTSEL
    /// (the Pico SDK's reset), as the page's "Reset to BOOTSEL" does through
    /// serial_open. Leaves the board in BOOTSEL: `picotool reboot` brings it back.
    /// RPC_TEST_BOOTSEL_PORT=/dev/serial/by-id/... cargo test -- --ignored bootsel
    #[test]
    #[ignore]
    fn bootsel_reset() {
        let path = std::env::var("RPC_TEST_BOOTSEL_PORT").expect("RPC_TEST_BOOTSEL_PORT");
        let port = serialport::new(&path, 1200).open().unwrap();
        let s = Session::start(port, |_| {}, |_| {}).unwrap();
        let _ = s.signals(Some(true), None);
        std::thread::sleep(Duration::from_millis(100));
        s.close();
        let gone = (0..50).any(|_| { std::thread::sleep(Duration::from_millis(100)); !std::path::Path::new(&path).exists() });
        assert!(gone, "the port is still there: the board did not restart");
    }

    /// The attached board, when one is named: RPC_TEST_PORT=/dev/serial/by-id/...
    /// Sends a blank line and expects the console to answer with something.
    #[test]
    #[ignore]
    fn board_answers() {
        let path = std::env::var("RPC_TEST_PORT").expect("RPC_TEST_PORT");
        let canon = std::fs::canonicalize(&path).unwrap().display().to_string();
        let listed = list().into_iter().find(|p| p.path == path || p.path == canon);
        let listed = listed.unwrap_or_else(|| panic!("the board is listed: {:?}", list()));
        // The page's chooser shows Raspberry Pi boards (VID 0x2e8a) unless told to list everything.
        assert_eq!(listed.vid, Some(0x2e8a), "{listed:?}");
        let port = serialport::new(&path, 115200).open().unwrap();
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let s = Session::start(port, move |b| { let _ = tx.send(b.to_vec()); }, |_| {}).unwrap();
        s.signals(Some(true), Some(true)).unwrap();
        s.write(b"\r").unwrap();
        let first = rx.recv_timeout(Duration::from_secs(3)).expect("the console answers");
        assert!(!first.is_empty());
        s.close();
    }
}
