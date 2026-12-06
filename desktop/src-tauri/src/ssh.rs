//! Wi-Fi for the page: link mode over SSH (LINK.md "Over SSH", in the RPCortex
//! repository), the way the phone app reaches a board.
//!
//! Pairing happens once, over the USB cable, in the page: the board is given this
//! computer's public key for the signed-in account, and the page hands back the
//! board's address, port, account and SSH host key fingerprint, which are kept here.
//! From then on `ssh_open` signs in with this computer's key, and only to a board
//! that presents the pinned host key: anything else on that address is refused
//! during the key exchange, before the key is offered and before a byte of link
//! traffic. The session's command is `link`; the board starts link mode itself and
//! sends HELLO first, so the page adopts it (link.js adoptRemoteLink) and never
//! sends 0x03, which on SSH ends link mode.
//!
//! Pairing can also happen without the cable, over the network: a board found by
//! scan.rs is opened with the account's password instead (`ssh_open_password`), and
//! only if it presents the host key the person was shown and confirmed (trust on
//! first use; the board's `ssh server fingerprint` shows the same). The page then
//! pairs over that session exactly as over the cable, and closes it.
//!
//! The private key is made the first time it is needed and stays in the app's data
//! folder (owner-only on Linux and macOS). The page never sees it: it can ask for
//! the public half, list and change the paired boards, and open one of them.

use std::borrow::Cow;
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client;
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKeyOrCertificate};
use russh::{ChannelMsg, ChannelWriteHalf, Disconnect};
use serde::{Deserialize, Serialize};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::Manager;

/// How long connecting, the key exchange and signing in may take together.
const CONNECT_WAIT: Duration = Duration::from_secs(10);
/// Sessions open at once. The board serves one host tool at a time anyway.
const OPEN_MAX: usize = 4;
/// The largest single write the page may send, as for a serial port.
const WRITE_MAX: usize = 1024 * 1024;
/// Paired boards kept at most.
const BOARDS_MAX: usize = 64;
/// What the board says before closing a session that never ran link mode, kept
/// to explain it ("Link mode is already running (one host tool at a time).").
const FIRST_WORDS: usize = 512;

const KEY_FILE: &str = "ssh_key";
const BOARDS_FILE: &str = "wifi-boards.json";
const KEY_COMMENT: &str = "rpc-studio-desktop";

/// A board paired for Wi-Fi: where it is, who signs in, and the host key it must present.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Board {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub fingerprint: String,
    #[serde(default)]
    pub board: String,
}

/// OpenSSH's SHA-256 fingerprint form: "SHA256:" and 43 characters of unpadded base64.
pub fn valid_fingerprint(s: &str) -> bool {
    match s.strip_prefix("SHA256:") {
        Some(b) => b.len() == 43 && b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/'),
        None => false,
    }
}

/// An address the page may name: a host name, IPv4 or IPv6, nothing else.
pub fn valid_host(s: &str) -> bool {
    !s.is_empty() && s.len() <= 253 && s.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b':' | b'_'))
}

/// An account name as the board allows one (sshserver.cpp name_sane).
pub fn valid_user(s: &str) -> bool {
    !s.is_empty() && s.len() <= 24 && s != "." && s != ".." && s.bytes().all(|c| c > b' ' && c < 127 && c != b'/' && c != b'\\')
}

impl Board {
    pub fn check(&self) -> Result<(), String> {
        if !valid_fingerprint(&self.fingerprint) { return Err("that is not an SSH key fingerprint".into()); }
        if !valid_host(&self.host) { return Err("that is not an address".into()); }
        if !valid_user(&self.user) { return Err("that is not an account name".into()); }
        if self.port == 0 { return Err("that is not a port".into()); }
        if self.name.is_empty() || self.name.len() > 64 || self.name.chars().any(|c| c.is_control()) {
            return Err("that is not a board name".into());
        }
        if self.board.len() > 64 || self.board.chars().any(|c| c.is_control()) { return Err("that is not a board type".into()); }
        Ok(())
    }

    /// The same board and account: pairing again replaces it (a new address, say).
    fn same(&self, fingerprint: &str, user: &str) -> bool {
        self.fingerprint == fingerprint && self.user == user
    }
}

/// `list` with `b` in it, replacing the entry for the same board and account.
pub fn remember(mut list: Vec<Board>, b: Board) -> Result<Vec<Board>, String> {
    b.check()?;
    list.retain(|x| !x.same(&b.fingerprint, &b.user));
    if list.len() >= BOARDS_MAX { return Err("too many boards are paired".into()); }
    list.push(b);
    Ok(list)
}

pub fn load_boards(dir: &Path) -> Vec<Board> {
    std::fs::read(dir.join(BOARDS_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<Board>>(&b).ok())
        .map(|v| v.into_iter().filter(|b| b.check().is_ok()).collect())
        .unwrap_or_default()
}

pub fn save_boards(dir: &Path, list: &[Board]) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{BOARDS_FILE}.new"));
    std::fs::write(&tmp, serde_json::to_vec_pretty(list).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, dir.join(BOARDS_FILE)).map_err(|e| e.to_string())
}

/// This computer's key: ECDSA P-256, which every RPCortex board with SSH accepts
/// (the phone app uses the same kind). Made once, then read back.
pub fn load_or_make_key(dir: &Path) -> Result<PrivateKey, String> {
    let path = dir.join(KEY_FILE);
    if let Ok(pem) = std::fs::read(&path) {
        return PrivateKey::from_openssh(&pem).map_err(|e| format!("this computer's SSH key could not be read ({e})"));
    }
    let mut key = PrivateKey::random(&mut rand::rng(), Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 }).map_err(|e| e.to_string())?;
    key.set_comment(KEY_COMMENT);
    let pem = key.to_openssh(russh::keys::ssh_key::LineEnding::LF).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut f = owner_only(&path).map_err(|e| format!("could not keep this computer's SSH key ({e})"))?;
    f.write_all(pem.as_bytes()).map_err(|e| e.to_string())?;
    Ok(key)
}

#[cfg(unix)]
fn owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

/// On Windows the app's data folder is the account's own already.
#[cfg(not(unix))]
fn owner_only(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().write(true).create_new(true).open(path)
}

/// The line that goes in the board's ~/.ssh/authorized_keys.
pub fn public_line(key: &PrivateKey) -> Result<String, String> {
    let mut p = key.public_key().clone();
    p.set_comment(KEY_COMMENT);
    p.to_openssh().map_err(|e| e.to_string())
}

/// Accepts the pinned host key and nothing else, and remembers what it was shown.
struct Pin {
    want: String,
    seen: Arc<Mutex<Option<String>>>,
}

impl client::Handler for Pin {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = key else { return Ok(false) };
        let fp = key.fingerprint(HashAlg::Sha256).to_string();
        let ok = fp == self.want;
        *self.seen.lock().unwrap_or_else(|e| e.into_inner()) = Some(fp);
        Ok(ok)
    }
}

/// An open link over SSH: the channel's writing half, the session, and the reader.
pub struct Conn {
    write: tokio::sync::Mutex<ChannelWriteHalf<client::Msg>>,
    handle: client::Handle<Pin>,
    closing: Arc<AtomicBool>,
    reader: tokio::task::JoinHandle<()>,
}

/// How to sign in: this computer's key (a paired board), or the account's password
/// (pairing over the network, once).
pub enum Auth {
    Key(PrivateKey),
    Password(String),
}

/// Sign in to `host` as `user` with `auth`, only if its host key is `fingerprint`,
/// and run `link`. `on_data` gets the session's bytes as they come; `on_end` is
/// called once if the board ends it (it restarted, left the network, or refused
/// to run link mode), and never after `close`.
pub async fn connect(
    host: &str,
    port: u16,
    user: &str,
    auth: Auth,
    fingerprint: &str,
    on_data: impl Fn(&[u8]) + Send + 'static,
    on_end: impl Fn(String) + Send + 'static,
) -> Result<Conn, String> {
    if !valid_fingerprint(fingerprint) {
        return Err("No host key is pinned for this board: pair it first (over the cable, or found on the network).".into());
    }
    let config = Arc::new(client::Config {
        preferred: russh::Preferred {
            // The board has one host key, ECDSA P-256 (sshtrans.cpp).
            key: Cow::Owned(vec![Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 }]),
            ..Default::default()
        },
        nodelay: true,
        ..Default::default()
    });
    let seen = Arc::new(Mutex::new(None));
    let pin = Pin { want: fingerprint.to_string(), seen: seen.clone() };
    let addr = (host.to_string(), port);
    let user_s = user.to_string();
    let by_password = matches!(auth, Auth::Password(_));
    let signing_in = async move {
        let mut h = client::connect(config, addr, pin).await?;
        let r = match auth {
            Auth::Key(key) => h.authenticate_publickey(user_s, PrivateKeyWithHashAlg::new(Arc::new(key), None)).await?,
            Auth::Password(pw) => h.authenticate_password(user_s, pw).await?,
        };
        Ok::<_, russh::Error>((h, r.success()))
    };
    let (handle, signed_in) = match tokio::time::timeout(CONNECT_WAIT, signing_in).await {
        Err(_) => return Err(format!("Nothing answered at {host}:{port}. Is the board on the same Wi-Fi, with its SSH server on?")),
        Ok(Err(e)) => {
            let shown = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
            return Err(connect_error(host, port, fingerprint, shown, e, by_password));
        }
        Ok(Ok(v)) => v,
    };
    if !signed_in && by_password {
        let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
        return Err(format!(
            "The board at {host} turned the password away for {user}. Check the account and the password (the board waits a \
             little longer after each wrong one); an account with no password cannot sign in over the network."
        ));
    }
    if !signed_in {
        let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
        return Err(format!(
            "The board at {host} turned this computer's key away for {user}. Pair it again over the cable \
             (the key may have been taken out of ~/.ssh/authorized_keys)."
        ));
    }
    let chan = match handle.channel_open_session().await {
        Ok(c) => c,
        Err(e) => {
            let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
            return Err(format!("The board would not start a session ({e}). It serves two at a time."));
        }
    };
    if let Err(e) = chan.exec(true, "link").await {
        let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
        return Err(format!("The board would not run link mode over SSH ({e})."));
    }
    let (mut read, write) = chan.split();
    let closing = Arc::new(AtomicBool::new(false));
    let flag = closing.clone();
    let reader = tokio::spawn(async move {
        let mut first: Vec<u8> = Vec::new();
        let mut framed = false;
        let mut refused = false;
        loop {
            match read.wait().await {
                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                    if !framed {
                        framed = data.contains(&0x1e);
                        if first.len() < FIRST_WORDS {
                            let n = (FIRST_WORDS - first.len()).min(data.len());
                            first.extend_from_slice(&data[..n]);
                        }
                    }
                    on_data(&data);
                }
                Some(ChannelMsg::Failure) => refused = true,
                Some(ChannelMsg::Close) | None => break,
                Some(_) => {}
            }
        }
        if flag.load(Ordering::Acquire) { return; }
        let said = String::from_utf8_lossy(&first).trim().to_string();
        on_end(if refused {
            "The board would not run link mode over SSH. It needs firmware v2.0.700 or later.".into()
        } else if !framed && !said.is_empty() {
            format!("The board ended the session: {said}")
        } else {
            "The connection to the board ended (it restarted, or one of you left the Wi-Fi).".into()
        });
    });
    Ok(Conn { write: tokio::sync::Mutex::new(write), handle, closing, reader })
}

fn connect_error(host: &str, port: u16, fingerprint: &str, seen: Option<String>, e: russh::Error, pairing: bool) -> String {
    if let Some(s) = seen.filter(|s| s != fingerprint) {
        if pairing {
            return format!(
                "The board at {host} showed another SSH key ({s}) than the one checked ({fingerprint}), so the password was not sent. \
                 Find boards again and check the new one with 'ssh server fingerprint' on the board."
            );
        }
        return format!(
            "The board at {host} is not the one paired: its SSH key is {s}, not {fingerprint}. \
             If it was reset or its key renewed, pair it again over the cable."
        );
    }
    match e {
        russh::Error::IO(io) => match io.kind() {
            std::io::ErrorKind::ConnectionRefused => {
                format!("{host} refused the connection on port {port}: the board's SSH server may be off ('sudo ssh server on').")
            }
            _ => format!("Could not reach {host}:{port} ({io})."),
        },
        e => format!("SSH to {host} failed: {e}"),
    }
}

impl Conn {
    pub async fn write(&self, data: &[u8]) -> Result<(), String> {
        if self.closing.load(Ordering::Acquire) { return Err("the connection is closed".into()); }
        self.write.lock().await.data_bytes(data.to_vec()).await.map_err(|e| format!("the connection is closed ({e})"))
    }

    /// Close the channel and the session; the reader stops without reporting a loss.
    pub async fn close(&self) {
        self.closing.store(true, Ordering::Release);
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let _ = self.write.lock().await.close().await;
            let _ = self.handle.disconnect(Disconnect::ByApplication, "", "en").await;
        })
        .await;
        self.reader.abort();
    }
}

/// The app's Wi-Fi state: where the key and the paired boards are kept, and the
/// open sessions.
#[derive(Default)]
pub struct Wifi {
    dir: Option<PathBuf>,
    boards: Mutex<()>,
    next: AtomicU32,
    open: Mutex<HashMap<u32, Arc<Conn>>>,
}

impl Wifi {
    /// Keep the key and the pairings in `dir` instead of the app's data folder
    /// (the end-to-end check uses a folder of its own).
    pub fn at(dir: PathBuf) -> Wifi {
        Wifi { dir: Some(dir), ..Default::default() }
    }

    fn dir(&self, app: &tauri::AppHandle) -> Result<PathBuf, String> {
        match &self.dir {
            Some(d) => Ok(d.clone()),
            None => app.path().app_data_dir().map_err(|e| e.to_string()),
        }
    }

    /// Where the key and the pairings are kept (Settings shows it).
    pub fn dir_for(&self, app: &tauri::AppHandle) -> Result<PathBuf, String> {
        self.dir(app)
    }

    /// The paired boards, or none when the folder cannot be read.
    pub fn boards_for(&self, app: &tauri::AppHandle) -> Vec<Board> {
        let Ok(dir) = self.dir(app) else { return vec![] };
        let _g = self.boards.lock().unwrap_or_else(|e| e.into_inner());
        load_boards(&dir)
    }

    fn keep(&self, conn: Conn) -> Result<u32, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.open.lock().unwrap_or_else(|e| e.into_inner()).insert(id, Arc::new(conn));
        Ok(id)
    }

    /// Close every session: the page that opened them has gone (reloaded or closed). A
    /// session left open would hold link mode on the board, which serves one host tool
    /// at a time, and turn the new page away.
    pub async fn close_all(&self) {
        let all: Vec<Arc<Conn>> = self.open.lock().unwrap_or_else(|e| e.into_inner()).drain().map(|(_, c)| c).collect();
        for c in all {
            c.close().await;
        }
    }

    fn room(&self) -> Result<(), String> {
        if self.open.lock().unwrap_or_else(|e| e.into_inner()).len() >= OPEN_MAX {
            return Err("too many connections open".into());
        }
        Ok(())
    }

    fn get(&self, id: u32) -> Result<Arc<Conn>, String> {
        self.open.lock().unwrap_or_else(|e| e.into_inner()).get(&id).cloned().ok_or_else(|| "the connection is closed".into())
    }
}

/// This computer's public key, for the board's authorized_keys (made on first use).
#[tauri::command]
pub async fn ssh_key(app: tauri::AppHandle, wifi: tauri::State<'_, Wifi>) -> Result<String, String> {
    let dir = wifi.dir(&app)?;
    let _g = wifi.boards.lock().unwrap_or_else(|e| e.into_inner());
    public_line(&load_or_make_key(&dir)?)
}

#[tauri::command]
pub async fn ssh_boards(app: tauri::AppHandle, wifi: tauri::State<'_, Wifi>) -> Result<Vec<Board>, String> {
    let dir = wifi.dir(&app)?;
    let _g = wifi.boards.lock().unwrap_or_else(|e| e.into_inner());
    Ok(load_boards(&dir))
}

/// Keep a board paired over the cable, or its new address; replaces the entry for
/// the same board and account.
#[tauri::command]
pub async fn ssh_remember(app: tauri::AppHandle, wifi: tauri::State<'_, Wifi>, board: Board) -> Result<Vec<Board>, String> {
    let dir = wifi.dir(&app)?;
    let _g = wifi.boards.lock().unwrap_or_else(|e| e.into_inner());
    let list = remember(load_boards(&dir), board)?;
    save_boards(&dir, &list)?;
    Ok(list)
}

#[tauri::command]
pub async fn ssh_forget(app: tauri::AppHandle, wifi: tauri::State<'_, Wifi>, fingerprint: String, user: String) -> Result<Vec<Board>, String> {
    let dir = wifi.dir(&app)?;
    let _g = wifi.boards.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = load_boards(&dir);
    list.retain(|b| !b.same(&fingerprint, &user));
    save_boards(&dir, &list)?;
    Ok(list)
}

/// Open link mode on a paired board, named by its host key and account: the address
/// and port are the ones kept with the pairing, so this computer's key is offered
/// only to a board in the paired list, and only once it has shown the pinned host key.
#[tauri::command]
pub async fn ssh_open(
    app: tauri::AppHandle,
    wifi: tauri::State<'_, Wifi>,
    fingerprint: String,
    user: String,
    on_data: Channel<InvokeResponseBody>,
    on_state: Channel<String>,
) -> Result<u32, String> {
    let dir = wifi.dir(&app)?;
    let (board, key) = {
        let _g = wifi.boards.lock().unwrap_or_else(|e| e.into_inner());
        let board = load_boards(&dir)
            .into_iter()
            .find(|b| b.same(&fingerprint, &user))
            .ok_or("This board is not paired for Wi-Fi: pair it over the cable first.")?;
        (board, load_or_make_key(&dir)?)
    };
    wifi.room()?;
    let conn = connect(
        &board.host,
        board.port,
        &board.user,
        Auth::Key(key),
        &board.fingerprint,
        move |b| {
            let _ = on_data.send(InvokeResponseBody::Raw(b.to_vec()));
        },
        move |why| {
            let _ = on_state.send(why);
        },
    )
    .await?;
    wifi.keep(conn)
}

/// Pairing over the network: open link mode on a board with the account's password,
/// only if it presents `fingerprint`, the host key the person was shown (from the
/// scan) and said is the board's. The page pairs over it (puts this computer's key
/// in the account's authorized_keys), closes it, and from then on uses `ssh_open`.
/// The password is used for this one sign-in and not kept.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn ssh_open_password(
    wifi: tauri::State<'_, Wifi>,
    host: String,
    port: u16,
    user: String,
    password: String,
    fingerprint: String,
    on_data: Channel<InvokeResponseBody>,
    on_state: Channel<String>,
) -> Result<u32, String> {
    if !valid_host(&host) || port == 0 {
        return Err("that is not an address".into());
    }
    if !valid_user(&user) {
        return Err("that is not an account name".into());
    }
    if !valid_fingerprint(&fingerprint) {
        return Err("The board's host key was not seen, so there is nothing to check it against: find it again.".into());
    }
    if password.is_empty() || password.len() > 256 {
        return Err("Type the account's password: an account with no password cannot sign in over the network.".into());
    }
    wifi.room()?;
    let conn = connect(
        &host,
        port,
        &user,
        Auth::Password(password),
        &fingerprint,
        move |b| {
            let _ = on_data.send(InvokeResponseBody::Raw(b.to_vec()));
        },
        move |why| {
            let _ = on_state.send(why);
        },
    )
    .await?;
    wifi.keep(conn)
}

/// The bytes are the request body itself; the connection's id is the x-conn header.
#[tauri::command]
pub async fn ssh_write(wifi: tauri::State<'_, Wifi>, request: Request<'_>) -> Result<(), String> {
    let id: u32 = request
        .headers()
        .get("x-conn")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or("no connection named")?;
    let data = match request.body() {
        InvokeBody::Raw(b) => b,
        _ => return Err("expected bytes".into()),
    };
    if data.len() > WRITE_MAX {
        return Err("write too large".into());
    }
    let conn = wifi.get(id)?;
    conn.write(data).await
}

#[tauri::command]
pub async fn ssh_close(wifi: tauri::State<'_, Wifi>, id: u32) -> Result<(), String> {
    let c = wifi.open.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    if let Some(c) = c {
        c.close().await;
    }
    Ok(())
}


/// A throwaway OpenSSH sshd and keys, for this file's tests and scan.rs's.
#[cfg(test)]
pub(crate) mod tests_support {
    use super::*;

    pub fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("rpc-studio-ssh-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    // --- against OpenSSH's sshd, run as this user on a free local port ---------------
    // Linux only (CI's Ubuntu has sshd; macOS's has not been tried as a plain user),
    // and skipped where there is no sshd.

    /// A throwaway sshd: its own host key, one authorized key, and a forced command
    /// that writes what was asked for to `ran` (so a test can tell whether anything
    /// ran at all), says hello with a frame-like line, and echoes.
    #[cfg(target_os = "linux")]
    pub struct Sshd {
        child: std::process::Child,
        pub port: u16,
        pub fingerprint: String,
        pub ran: PathBuf,
        pub dir: PathBuf,
    }

    #[cfg(target_os = "linux")]
    impl Sshd {
        pub fn start(tag: &str, client: &PrivateKey) -> Option<Sshd> {
            let sshd = ["/usr/sbin/sshd", "/usr/local/sbin/sshd", "/opt/homebrew/sbin/sshd"].into_iter().find(|p| Path::new(p).exists())?;
            let dir = scratch(tag);
            let host = PrivateKey::random(&mut rand::rng(), Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 }).unwrap();
            let hk = dir.join("host_key");
            owner_only(&hk).unwrap().write_all(host.to_openssh(russh::keys::ssh_key::LineEnding::LF).unwrap().as_bytes()).unwrap();
            std::fs::write(dir.join("authorized_keys"), public_line(client).unwrap() + "\n").unwrap();
            let ran = dir.join("ran");
            let script = dir.join("forced.sh");
            std::fs::write(&script, format!(
                "#!/bin/sh\nprintf '%s' \"$SSH_ORIGINAL_COMMAND\" > '{}'\nprintf '\\036HELLO os=test\\n'\nexec cat\n", ran.display())).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let cfg = dir.join("sshd_config");
            std::fs::write(&cfg, format!(
                "Port {port}\nListenAddress 127.0.0.1\nHostKey {hk}\nAuthorizedKeysFile {ak}\nPidFile none\nUsePAM no\n\
                 StrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\n\
                 ForceCommand {script}\nLogLevel VERBOSE\n",
                hk = hk.display(), ak = dir.join("authorized_keys").display(), script = script.display())).unwrap();
            let log = std::fs::File::create(dir.join("log")).unwrap();
            let child = std::process::Command::new(sshd)
                .args(["-D", "-e", "-f"]).arg(&cfg)
                .stdout(log.try_clone().unwrap()).stderr(log)
                .spawn().ok()?;
            let up = (0..50).any(|_| {
                std::thread::sleep(Duration::from_millis(100));
                std::net::TcpStream::connect(("127.0.0.1", port)).is_ok()
            });
            let mut s = Sshd { child, port, fingerprint: host.public_key().fingerprint(HashAlg::Sha256).to_string(), ran, dir };
            if !up {
                eprintln!("sshd did not start: {}", std::fs::read_to_string(s.dir.join("log")).unwrap_or_default());
                let _ = s.child.kill();
                return None;
            }
            Some(s)
        }
    }

    #[cfg(target_os = "linux")]
    impl Drop for Sshd {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    pub fn key() -> PrivateKey {
        PrivateKey::random(&mut rand::rng(), Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 }).unwrap()
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use super::tests_support::{key, scratch};
    #[cfg(target_os = "linux")]
    use super::tests_support::Sshd;
    use std::sync::mpsc;

    fn board(fp: &str, user: &str, host: &str) -> Board {
        Board { name: "vela".into(), host: host.into(), port: 22, user: user.into(), fingerprint: fp.into(), board: "pico2_w".into() }
    }

    const FP: &str = "SHA256:pvg060Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m60";
    const FP2: &str = "SHA256:AAAA60Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m60";

    #[test]
    fn checks() {
        assert!(valid_fingerprint(FP));
        assert!(!valid_fingerprint("SHA256:short"));
        assert!(!valid_fingerprint("MD5:pvg060Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m60"));
        assert!(!valid_fingerprint("SHA256:pvg060Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m6="));
        assert!(valid_host("10.1.1.17") && valid_host("vela.local") && valid_host("fe80::1"));
        assert!(!valid_host("") && !valid_host("a b") && !valid_host("x;rm") && !valid_host("h\n"));
        assert!(valid_user("dash") && !valid_user("..") && !valid_user("a/b") && !valid_user("") && !valid_user(&"x".repeat(25)));
        let mut b = board(FP, "dash", "10.1.1.17");
        assert!(b.check().is_ok());
        b.port = 0;
        assert!(b.check().is_err());
    }

    #[test]
    fn remember_replaces_the_same_board_and_account() {
        let l = remember(vec![], board(FP, "dash", "10.1.1.17")).unwrap();
        let l = remember(l, board(FP, "root", "10.1.1.17")).unwrap();
        let l = remember(l, board(FP2, "dash", "10.1.1.20")).unwrap();
        assert_eq!(l.len(), 3);
        // Pairing again, at a new address: one entry, the new address.
        let l = remember(l, board(FP, "dash", "10.1.1.99")).unwrap();
        assert_eq!(l.len(), 3);
        assert_eq!(l.iter().filter(|b| b.fingerprint == FP && b.user == "dash").count(), 1);
        assert!(l.iter().any(|b| b.host == "10.1.1.99"));
        assert!(remember(l, board("nope", "dash", "x")).is_err());
    }

    #[test]
    fn boards_survive_a_restart() {
        let d = scratch("boards");
        assert!(load_boards(&d).is_empty());
        let l = remember(vec![], board(FP, "dash", "10.1.1.17")).unwrap();
        save_boards(&d, &l).unwrap();
        assert_eq!(load_boards(&d), l);
        // A file someone edited badly loses the bad entries, not the good ones.
        std::fs::write(d.join(BOARDS_FILE), br#"[{"name":"x","host":"a b","port":22,"user":"dash","fingerprint":"no"},
            {"name":"vela","host":"10.1.1.17","port":22,"user":"dash","fingerprint":"SHA256:pvg060Zl4/G11MLDkIZvv9cqfjesFGhktH4+3qy+m60"}]"#).unwrap();
        assert_eq!(load_boards(&d).len(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn key_is_made_once_and_kept_private() {
        let d = scratch("key");
        let a = load_or_make_key(&d).unwrap();
        let b = load_or_make_key(&d).unwrap();
        assert_eq!(public_line(&a).unwrap(), public_line(&b).unwrap());
        let line = public_line(&a).unwrap();
        assert!(line.starts_with("ecdsa-sha2-nistp256 AAAA"), "{line}");
        assert!(line.ends_with(" rpc-studio-desktop"), "{line}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(d.join(KEY_FILE)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The pinned key: `link` runs, the first bytes arrive, writes come back, and
    /// closing is not reported as a loss.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn pinned_board_runs_link() {
        let k = key();
        let Some(d) = Sshd::start("sshd-ok", &k) else { eprintln!("no sshd here: skipped"); return };
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let (etx, erx) = mpsc::channel::<String>();
        let c = connect("127.0.0.1", d.port, &whoami(), Auth::Key(k), &d.fingerprint, move |b| { let _ = tx.send(b.to_vec()); }, move |w| { let _ = etx.send(w); })
            .await
            .expect("connects");
        let mut got = Vec::new();
        let hello = b"\x1eHELLO os=test\n";
        while got.len() < hello.len() {
            let b = rx.recv_timeout(Duration::from_secs(5));
            let b = b.unwrap_or_else(|_| panic!("no hello; sshd said: {}", std::fs::read_to_string(d.dir.join("log")).unwrap_or_default()));
            got.extend(b);
        }
        assert_eq!(&got[..], hello);
        assert_eq!(std::fs::read_to_string(&d.ran).unwrap(), "link");
        // 100 KB there and back, in pieces (cat echoes it).
        let data: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        for piece in data.chunks(4096) { c.write(piece).await.unwrap(); }
        let mut back = Vec::new();
        while back.len() < data.len() {
            back.extend(rx.recv_timeout(Duration::from_secs(5)).expect("the echo"));
        }
        assert_eq!(back, data);
        c.close().await;
        assert!(erx.recv_timeout(Duration::from_millis(300)).is_err(), "closing is not a lost connection");
    }

    /// Another host key on that address: refused in the key exchange, so the key is
    /// never offered and nothing runs.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn another_host_key_is_refused_before_anything_runs() {
        let k = key();
        let Some(d) = Sshd::start("sshd-pin", &k) else { eprintln!("no sshd here: skipped"); return };
        let e = connect("127.0.0.1", d.port, &whoami(), Auth::Key(k), FP, |_| {}, |_| {}).await.err().expect("refused");
        assert!(e.contains("is not the one paired") && e.contains(&d.fingerprint), "{e}");
        std::thread::sleep(Duration::from_millis(300));
        assert!(!d.ran.exists(), "something ran");
        let log = std::fs::read_to_string(d.dir.join("log")).unwrap_or_default();
        assert!(!log.contains("Accepted publickey") && !log.contains("Failed publickey"), "the key was offered: {log}");
    }

    /// A key the board does not have is turned away, in words.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn unknown_key_is_turned_away() {
        let k = key();
        let Some(d) = Sshd::start("sshd-key", &k) else { eprintln!("no sshd here: skipped"); return };
        let e = connect("127.0.0.1", d.port, &whoami(), Auth::Key(key()), &d.fingerprint, |_| {}, |_| {}).await.err().expect("refused");
        assert!(e.contains("turned this computer's key away"), "{e}");
        assert!(!d.ran.exists());
    }

    /// A wrong password (this sshd takes none at all) is turned away in words, and nothing runs.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_password_turned_away() {
        let k = key();
        let Some(d) = Sshd::start("sshd-pw", &k) else { eprintln!("no sshd here: skipped"); return };
        let e = connect("127.0.0.1", d.port, &whoami(), Auth::Password("wrong".into()), &d.fingerprint, |_| {}, |_| {})
            .await.err().expect("refused");
        assert!(e.contains("turned the password away"), "{e}");
        assert!(!d.ran.exists());
        // and a password goes only to the host key that was confirmed
        let e = connect("127.0.0.1", d.port, &whoami(), Auth::Password("wrong".into()), FP, |_| {}, |_| {}).await.err().expect("refused");
        assert!(e.contains("the password was not sent"), "{e}");
        let log = std::fs::read_to_string(d.dir.join("log")).unwrap_or_default();
        assert_eq!(log.matches("Failed password").count() + log.matches("Failed none").count() <= 1, true, "{log}");
    }

    /// Nothing listening: said plainly.
    #[tokio::test(flavor = "multi_thread")]
    async fn nobody_there() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let e = connect("127.0.0.1", port, "dash", Auth::Key(key()), FP, |_| {}, |_| {}).await.err().expect("refused");
        assert!(e.contains("refused the connection") || e.contains("Could not reach"), "{e}");
        let e = connect("127.0.0.1", 22, "dash", Auth::Key(key()), "SHA256:nope", |_| {}, |_| {}).await.err().expect("no pin");
        assert!(e.contains("pair it first"), "{e}");
    }

    fn b64(s: &str) -> Vec<u8> {
        const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let (mut out, mut acc, mut bits) = (Vec::new(), 0u32, 0);
        for c in s.bytes().filter(|c| *c != b'=') {
            let Some(v) = A.iter().position(|a| *a == c) else { continue };
            acc = (acc << 6) | v as u32;
            bits += 6;
            if bits >= 8 { bits -= 8; out.push((acc >> bits) as u8); }
        }
        out
    }

    #[cfg(target_os = "linux")]
    fn whoami() -> String {
        std::env::var("USER").ok().filter(|u| !u.is_empty()).unwrap_or_else(|| {
            String::from_utf8_lossy(&std::process::Command::new("id").arg("-un").output().unwrap().stdout).trim().to_string()
        })
    }

    /// A real board, paired already: RPC_TEST_SSH=host[:port] RPC_TEST_SSH_USER=dash
    /// RPC_TEST_SSH_DIR=<folder holding ssh_key and wifi-boards.json>. Gets HELLO and
    /// runs `ver` over the link. cargo test -- --ignored real_board
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn real_board() {
        let dir = PathBuf::from(std::env::var("RPC_TEST_SSH_DIR").expect("RPC_TEST_SSH_DIR"));
        let user = std::env::var("RPC_TEST_SSH_USER").unwrap_or_else(|_| "dash".into());
        let want = std::env::var("RPC_TEST_SSH").expect("RPC_TEST_SSH");
        let b = load_boards(&dir).into_iter().find(|b| b.user == user && want.starts_with(&b.host)).expect("a paired board at that address");
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let c = connect(&b.host, b.port, &b.user, Auth::Key(load_or_make_key(&dir).unwrap()), &b.fingerprint, move |d| { let _ = tx.send(d.to_vec()); }, |_| {})
            .await
            .expect("connects");
        let mut got = Vec::new();
        let until = std::time::Instant::now() + Duration::from_secs(8);
        while !String::from_utf8_lossy(&got).contains("\x1eHELLO") || !got.ends_with(b"\n") {
            got.extend(rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now())).expect("HELLO"));
        }
        println!("{}", String::from_utf8_lossy(&got).trim());
        c.write(b"EXEC ver\n").await.unwrap();
        let mut out = Vec::new();
        let until = std::time::Instant::now() + Duration::from_secs(8);
        let done = |o: &[u8]| String::from_utf8_lossy(o).lines().any(|l| l.starts_with("\x1eOK") || l.starts_with("\x1eERR"));
        while !done(&out) {
            out.extend(rx.recv_timeout(until.saturating_duration_since(std::time::Instant::now())).expect("ver's answer"));
        }
        // The command's output comes in OUT frames, base64 (LINK.md).
        let raw = String::from_utf8_lossy(&out).to_string();
        let text: String = raw.lines().filter_map(|l| l.strip_prefix("\x1eOUT ")).map(|b| String::from_utf8_lossy(&b64(b.trim())).to_string()).collect();
        println!("{}", text.trim());
        println!("{}", raw.lines().find(|l| l.starts_with("\x1eOK")).unwrap_or("").trim());
        assert!(text.contains("RPCortex"), "{raw}");
        // Round trips: what each chunk of a file transfer waits for.
        let t = std::time::Instant::now();
        for _ in 0..30 {
            c.write(b"PING\n").await.unwrap();
            let mut a = Vec::new();
            while !a.ends_with(b"\x1eOK\n") {
                a.extend(rx.recv_timeout(Duration::from_secs(5)).expect("PING's answer"));
            }
        }
        println!("30 PINGs, {:.1} ms each", t.elapsed().as_secs_f64() * 1000.0 / 30.0);
        c.write(b"BYE\n").await.unwrap();
        c.close().await;
    }
}
