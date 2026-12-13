//! Finding boards on this computer's network. A board does not announce itself
//! (there is no mDNS), but its SSH server greets every connection with a version
//! line naming RPCortex ("SSH-2.0-RPCortex_2"). So the scan connects to port 22 on
//! every address of this computer's own IPv4 networks, a few hundred at a time with
//! short time limits, and reads what each says first. It sends nothing to a host
//! that is not RPCortex: an SSH server speaks first, and anything else is dropped.
//!
//! For a board, the same connection then goes on to SSH's key exchange (the bytes
//! already read are handed to it again), only far enough to see the board's host
//! key, and is refused there, before any sign-in. That fingerprint is what the
//! person checks against `ssh server fingerprint` on the board before pairing. One
//! connection per board matters: a board turns away a seventh new connection from
//! one address inside 30 seconds (sshd.cpp SSHD_RATE_PER_IP), and pairing needs
//! two more.

use std::net::{Ipv4Addr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;

use russh::client;
use russh::keys::{Algorithm, EcdsaCurve, HashAlg, PublicKeyOrCertificate};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;

/// How long a connection may take to be accepted (a home network answers in a few ms).
pub const CONNECT_WAIT: Duration = Duration::from_millis(700);
/// How long a host that accepted may take to say what it is.
pub const GREETING_WAIT: Duration = Duration::from_millis(1500);
/// The key exchange, to see the host key (a board's ECDH takes well under a second).
pub const KEY_WAIT: Duration = Duration::from_secs(6);
/// Connections being tried at once: well under the usual limit of 1024 open files.
pub const AT_ONCE: usize = 128;
/// A network wider than a /24 is scanned only in the /24 around this computer, and
/// no more than MAX_HOSTS addresses in all: the same rules as `rpc devices`
/// (rpctool/scan.py), so the two find the same boards.
pub const WIDEST: u8 = 24;
pub const MAX_HOSTS: usize = 1024;
/// What is read at most while waiting for the greeting.
const GREETING_MAX: usize = 1024;

/// A board that answered.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Found {
    pub host: String,
    pub port: u16,
    /// Its version line, "SSH-2.0-RPCortex_2"; empty when `busy`.
    pub version: String,
    /// It took the connection and closed it at once, saying nothing: what a board
    /// does with both its SSH sessions in use, or while it turns quick reconnects
    /// away (sshd.cpp accept_one). Maybe a board; try again in a moment.
    #[serde(default)]
    pub busy: bool,
    /// Its SSH host key, "SHA256:...", when the key exchange got that far.
    pub fingerprint: Option<String>,
}

/// The version line out of what a server sent first: RFC 4253 lets it send other
/// lines before it. Some(line) only for an RPCortex board.
pub fn parse_greeting(buf: &[u8]) -> Option<String> {
    for raw in buf.split(|b| *b == b'\n') {
        let line = String::from_utf8_lossy(raw);
        let line = line.trim_end_matches('\r');
        if line.starts_with("SSH-") {
            return line.starts_with("SSH-2.0-RPCortex").then(|| line.chars().filter(|c| !c.is_control()).take(80).collect());
        }
    }
    None
}

/// Whether the version line has arrived in full (or what was read cannot hold one).
fn greeting_done(buf: &[u8]) -> bool {
    if buf.len() >= GREETING_MAX {
        return true;
    }
    let mut lines: Vec<&[u8]> = buf.split(|b| *b == b'\n').collect();
    lines.pop(); // the line still coming
    lines.iter().any(|l| l.starts_with(b"SSH-"))
}

/// The addresses to try on one network of this computer: every host of it but this
/// computer itself (and its network and broadcast addresses), and only the /24
/// around this computer when the network is wider. None for a point-to-point link
/// (/31, /32).
pub fn hosts(me: Ipv4Addr, prefix: u8) -> Vec<Ipv4Addr> {
    if prefix >= 31 || prefix == 0 {
        return vec![];
    }
    let prefix = prefix.max(WIDEST);
    let mask: u32 = u32::MAX << (32 - prefix);
    let net = u32::from(me) & mask;
    let last = net | !mask;
    ((net + 1)..last).map(Ipv4Addr::from).filter(|a| *a != me).collect()
}

/// Interfaces that lead to containers, virtual machines and VPNs, not to a room with
/// boards in it (the names rpctool/scan.py leaves out).
const VIRTUAL: [&str; 21] = ["docker", "br-", "veth", "virbr", "vmnet", "vboxnet", "lxc", "lxd", "cni", "flannel", "cali",
                             "tailscale", "utun", "zt", "wg", "tun", "tap", "podman", "awdl", "llw", "anpi"];

/// Networks that never hold a board: loopback, link-local, and virtual interfaces.
pub fn wanted(name: &str, ip: Ipv4Addr) -> bool {
    let n = name.to_ascii_lowercase();
    !(ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast()
        || VIRTUAL.iter().any(|v| n.starts_with(v)) || n.starts_with("bridge"))
}

/// Every address to try, from (interface, address, prefix length) and `extra`
/// addresses known another way (the routing table's), each taken as a /24 unless an
/// interface covers it already: once each, this computer's own left out, at most
/// MAX_HOSTS.
pub fn targets_with(ifaces: &[(String, Ipv4Addr, u8)], extra: &[Ipv4Addr]) -> Vec<Ipv4Addr> {
    let mut nets: Vec<(Ipv4Addr, u8)> = ifaces.iter().filter(|(n, ip, _)| wanted(n, *ip)).map(|(_, ip, p)| (*ip, *p)).collect();
    let covers = |net: &(Ipv4Addr, u8), a: Ipv4Addr| {
        let p = net.1.max(WIDEST);
        let m: u32 = u32::MAX << (32 - p as u32);
        u32::from(net.0) & m == u32::from(a) & m
    };
    let virt: Vec<Ipv4Addr> = ifaces.iter().filter(|(n, ip, _)| !wanted(n, *ip)).map(|(_, ip, _)| *ip).collect();
    for a in extra {
        if a.is_loopback() || a.is_link_local() || a.is_unspecified() || virt.contains(a) || nets.iter().any(|n| covers(n, *a)) {
            continue;
        }
        nets.push((*a, 24));
    }
    let own: Vec<Ipv4Addr> = nets.iter().map(|n| n.0).collect();
    let mut out: Vec<Ipv4Addr> = vec![];
    for (ip, prefix) in &nets {
        for h in hosts(*ip, *prefix) {
            if !own.contains(&h) && !out.contains(&h) {
                out.push(h);
                if out.len() >= MAX_HOSTS {
                    return out;
                }
            }
        }
    }
    out
}

pub fn targets(ifaces: &[(String, Ipv4Addr, u8)]) -> Vec<Ipv4Addr> {
    targets_with(ifaces, &[])
}

/// The address this computer reaches other networks from: a UDP socket's connect()
/// sends nothing, it only asks the routing table.
pub fn route_address() -> Option<Ipv4Addr> {
    for probe in ["10.255.255.255:9", "192.0.2.1:9"] {
        let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0") else { continue };
        if s.connect(probe).is_ok() {
            if let Ok(SocketAddr::V4(a)) = s.local_addr() {
                if !a.ip().is_unspecified() {
                    return Some(*a.ip());
                }
            }
        }
    }
    None
}

/// This computer's IPv4 networks: (interface, address, prefix length).
pub fn interfaces() -> Vec<(String, Ipv4Addr, u8)> {
    let Ok(list) = if_addrs::get_if_addrs() else { return vec![] };
    list.into_iter()
        .filter_map(|i| match i.addr {
            if_addrs::IfAddr::V4(v4) => Some((i.name, v4.ip, u32::from(v4.netmask).count_ones() as u8)),
            _ => None,
        })
        .collect()
}

/// A stream that first gives back bytes already read from it, so the key exchange
/// can run on the connection that read the greeting.
pub struct Replay<S> {
    pre: Vec<u8>,
    at: usize,
    inner: S,
}

impl<S> Replay<S> {
    pub fn new(pre: Vec<u8>, inner: S) -> Replay<S> {
        Replay { pre, at: 0, inner }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for Replay<S> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        if self.at < self.pre.len() {
            let n = (self.pre.len() - self.at).min(buf.remaining());
            let at = self.at;
            buf.put_slice(&self.pre[at..at + n]);
            self.at += n;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Replay<S> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, b: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, b)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Sees the host key and turns it down, so nothing is ever signed in to.
struct Look(Arc<Mutex<Option<String>>>);

impl client::Handler for Look {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        if let PublicKeyOrCertificate::PublicKey { key, .. } = key {
            *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(key.fingerprint(HashAlg::Sha256).to_string());
        }
        Ok(false)
    }
}

/// The host key's fingerprint, from a key exchange on `stream` (after `pre`, the
/// bytes already read from it), refused before any sign-in.
pub async fn fingerprint<S>(pre: Vec<u8>, stream: S) -> Option<String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let seen = Arc::new(Mutex::new(None));
    let config = Arc::new(client::Config {
        preferred: russh::Preferred {
            // A board's one host key is ECDSA P-256; OpenSSH (the tests) has one too.
            key: std::borrow::Cow::Owned(vec![Algorithm::Ecdsa { curve: EcdsaCurve::NistP256 }]),
            ..Default::default()
        },
        ..Default::default()
    });
    let _ = tokio::time::timeout(KEY_WAIT, client::connect_stream(config, Replay::new(pre, stream), Look(seen.clone()))).await;
    let fp = seen.lock().unwrap_or_else(|e| e.into_inner()).clone();
    fp
}

/// Why an address was not taken for a board. A scan drops these (a /24 of other
/// hosts is not news); an address typed by hand says which one it was.
#[derive(Debug, PartialEq)]
pub enum Miss {
    /// Something is there and refused the connection (no SSH server on that port).
    Refused,
    /// Nothing answered in time.
    TimedOut,
    /// The system said no route, no network, or the like.
    Unreachable(String),
    /// It took the connection and said nothing.
    Silent,
    /// It spoke, and is not an RPCortex SSH server: the first line it sent.
    NotBoard(String),
}

/// One address, given `connect_wait` to be accepted and `greeting_wait` to say what
/// it is: the board, or why not. Sends nothing to a host that is not a board.
pub async fn look(addr: SocketAddr, connect_wait: Duration, greeting_wait: Duration) -> Result<Found, Miss> {
    let mut s = match tokio::time::timeout(connect_wait, TcpStream::connect(addr)).await {
        Err(_) => return Err(Miss::TimedOut),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::ConnectionRefused => return Err(Miss::Refused),
        Ok(Err(e)) => return Err(Miss::Unreachable(e.to_string())),
        Ok(Ok(s)) => s,
    };
    let mut buf = Vec::with_capacity(256);
    // Some(true): the greeting is in; Some(false): closed at once with nothing said.
    let read = async {
        let mut chunk = [0u8; 256];
        while !greeting_done(&buf) {
            let n = s.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                return Some(false).filter(|_| buf.is_empty());
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        Some(true)
    };
    let host = addr.ip().to_string();
    match tokio::time::timeout(greeting_wait, read).await {
        Err(_) | Ok(None) => return Err(if buf.is_empty() { Miss::Silent } else { Miss::NotBoard(first_line(&buf)) }),
        Ok(Some(false)) => return Ok(Found { host, port: addr.port(), version: String::new(), busy: true, fingerprint: None }),
        Ok(Some(true)) => {}
    }
    let Some(version) = parse_greeting(&buf) else { return Err(Miss::NotBoard(first_line(&buf))) };
    let fingerprint = fingerprint(buf, s).await;
    Ok(Found { host, port: addr.port(), version, busy: false, fingerprint })
}

/// What a host sent first, as one printable line (for saying what it was instead).
fn first_line(buf: &[u8]) -> String {
    let text = String::from_utf8_lossy(buf);
    let line = text.split(['\r', '\n']).find(|l| !l.trim().is_empty()).unwrap_or("");
    line.chars().filter(|c| !c.is_control()).take(60).collect()
}

/// One address of a scan: Some(board) when an RPCortex SSH server answers there.
pub async fn probe(addr: SocketAddr) -> Option<Found> {
    look(addr, CONNECT_WAIT, GREETING_WAIT).await.ok()
}

// --- an address typed by hand (a tailnet 100.x address, a name, any IP) ---------------

/// A tailnet path may be relayed, and a Pico's tunnel is slower to answer than a
/// room's Wi-Fi: a typed address is given longer than a scan gives each of 250.
/// DEVICE-UNCONFIRMED over a real tailnet; the waits are generous on purpose.
pub const TYPED_CONNECT_WAIT: Duration = Duration::from_secs(5);
pub const TYPED_GREETING_WAIT: Duration = Duration::from_secs(4);
/// Looking a name up.
const LOOKUP_WAIT: Duration = Duration::from_secs(5);
/// Addresses a name may have that are tried, one after the other.
const TRY_MAX: usize = 4;

/// The address and port a person typed, checked and put in its plain form (brackets
/// off an IPv6 address, no trailing dot, lower case), or what is wrong with it.
/// Nothing here rejects a tailnet address (100.64.0.0/10): it is just an IPv4 one.
pub fn check_target(host: &str, port: u32) -> Result<(String, u16), String> {
    let h = host.trim();
    let h = h.strip_prefix('[').and_then(|x| x.strip_suffix(']')).unwrap_or(h);
    if h.is_empty() {
        return Err("Type the board's address: an IP address (a tailnet one starts with 100.) or a name.".into());
    }
    if h.contains("://") || h.contains('/') || h.contains('@') {
        return Err("Type the address only, with no account, scheme or path: the account is asked for when pairing.".into());
    }
    if port == 0 || port > 65535 {
        return Err("The port is a number from 1 to 65535 (22 is the board's usual one).".into());
    }
    let port = port as u16;
    if h.contains(':') {
        return match h.parse::<std::net::Ipv6Addr>() {
            Ok(a) => Ok((a.to_string(), port)),
            Err(_) => Err("Type the port in the Port box, not after the address.".into()),
        };
    }
    let h = h.strip_suffix('.').unwrap_or(h).to_ascii_lowercase();
    // Digits and dots only is meant as an IPv4 address, and has to be one.
    if !h.is_empty() && h.bytes().all(|c| c.is_ascii_digit() || c == b'.') {
        return h.parse::<Ipv4Addr>().map(|a| (a.to_string(), port)).map_err(|_| format!("{h} is not an IP address (four numbers from 0 to 255, like 100.101.102.103)."));
    }
    let label_ok = |l: &str| !l.is_empty() && l.len() <= 63 && !l.starts_with('-') && !l.ends_with('-')
        && l.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    if h.is_empty() || h.len() > 253 || !h.split('.').all(label_ok) {
        return Err(format!("{host} is not an address or a name a computer could look up."));
    }
    Ok((h, port))
}

/// The sentence for a miss on `host:port`.
pub fn miss_message(host: &str, port: u16, m: &Miss) -> String {
    match m {
        Miss::Refused => format!(
            "{host} refused the connection on port {port}: the board's SSH server may be off ('sudo ssh server on'), or it listens on another port."),
        Miss::TimedOut => format!(
            "Nothing answered at {host}:{port}. Check the address, that the board is on, and that this computer can reach it \
             (for a tailnet address: that Tailscale is connected here, and the board's tailnet package is up)."),
        Miss::Unreachable(why) => format!("Could not reach {host}:{port} ({why})."),
        Miss::Silent => format!("{host}:{port} accepted the connection but did not say what it is, so it is not offered for pairing. Is that the board's SSH port?"),
        Miss::NotBoard(said) if said.starts_with("SSH-") => format!("{host}:{port} is an SSH server, but not an RPCortex board (it said \"{said}\")."),
        Miss::NotBoard(said) => format!("{host}:{port} answered, but it is not an RPCortex board (it said \"{said}\"). Is that the board's SSH port?"),
    }
}

/// The board at an address typed by hand, with its host key, ready to pair; or the
/// reason it cannot be. Resolves a name (MagicDNS included) through the system.
pub async fn probe_address(host: &str, port: u32) -> Result<Found, String> {
    let (host, port) = check_target(host, port)?;
    let addrs: Vec<SocketAddr> = match tokio::time::timeout(LOOKUP_WAIT, tokio::net::lookup_host((host.as_str(), port))).await {
        Ok(Ok(it)) => it.collect(),
        _ => vec![],
    };
    if addrs.is_empty() {
        return Err(format!("Could not find {host}: no address for that name here. Check the spelling, or type its IP address."));
    }
    // IPv4 first: a board's SSH server is reached that way almost always.
    let mut addrs = addrs;
    addrs.sort_by_key(|a| a.is_ipv6());
    let mut last = Miss::TimedOut;
    for addr in addrs.into_iter().take(TRY_MAX) {
        match look(addr, TYPED_CONNECT_WAIT, TYPED_GREETING_WAIT).await {
            Ok(f) if f.busy => return Err(format!("{host}:{port} took the connection and closed it at once: a board with both its SSH sessions in use does that. Try again in a moment.")),
            Ok(f) if f.fingerprint.is_none() => return Err(format!("{host}:{port} answered as an RPCortex board, but its SSH host key was not seen, so there is nothing to check it against. Try again.")),
            // The address as typed is what is kept: a name keeps working when the address behind it changes.
            Ok(f) => return Ok(Found { host: host.clone(), ..f }),
            Err(m) => last = m,
        }
    }
    Err(miss_message(&host, port, &last))
}

/// Try every address at once, AT_ONCE at a time; the boards found, by address.
pub async fn scan(addrs: Vec<Ipv4Addr>, port: u16) -> Vec<Found> {
    let gate = Arc::new(tokio::sync::Semaphore::new(AT_ONCE));
    let mut set = tokio::task::JoinSet::new();
    for a in addrs {
        let gate = gate.clone();
        set.spawn(async move {
            let _p = gate.acquire_owned().await.ok()?;
            probe(SocketAddr::new(a.into(), port)).await
        });
    }
    let mut out = vec![];
    while let Some(r) = set.join_next().await {
        if let Ok(Some(f)) = r {
            out.push(f);
        }
    }
    out.sort_by_key(|f| f.host.parse::<Ipv4Addr>().map(u32::from).unwrap_or(0));
    out
}

/// A board found, with the pairing this computer has for it (same host key), if any.
#[derive(Serialize, Clone, Debug)]
pub struct Seen {
    #[serde(flatten)]
    pub found: Found,
    pub paired: Vec<crate::ssh::Board>,
}

/// "Find boards on this network": every board answering on port 22 of this
/// computer's own networks, and which of them this computer is paired with.
#[tauri::command]
pub async fn ssh_scan(app: tauri::AppHandle, wifi: tauri::State<'_, crate::ssh::Wifi>) -> Result<Vec<Seen>, String> {
    let addrs = targets_with(&interfaces(), &route_address().into_iter().collect::<Vec<_>>());
    if addrs.is_empty() {
        return Err("This computer is not on a network (no IPv4 address other than its own loopback).".into());
    }
    let found = scan(addrs, 22).await;
    let paired = wifi.boards_for(&app);
    Ok(found
        .into_iter()
        .map(|f| {
            let p = paired.iter().filter(|b| f.fingerprint.as_deref() == Some(b.fingerprint.as_str())).cloned().collect();
            Seen { found: f, paired: p }
        })
        .collect())
}

/// "Add by address": the board at an address typed by hand (a tailnet 100.x address,
/// a name, any IP), looked at the way a scan looks at each address, and which of
/// this computer's pairings it matches. The page hands it to the same pairing.
#[tauri::command]
pub async fn ssh_probe(app: tauri::AppHandle, wifi: tauri::State<'_, crate::ssh::Wifi>, host: String, port: u32) -> Result<Seen, String> {
    let found = probe_address(&host, port).await?;
    let paired = wifi.boards_for(&app);
    let p = paired.iter().filter(|b| found.fingerprint.as_deref() == Some(b.fingerprint.as_str())).cloned().collect();
    Ok(Seen { found, paired: p })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn only_an_rpcortex_greeting_counts() {
        assert_eq!(parse_greeting(b"SSH-2.0-RPCortex_2\r\n"), Some("SSH-2.0-RPCortex_2".into()));
        assert_eq!(parse_greeting(b"SSH-2.0-RPCortex_2\r\n\x00\x00\x01\x14kexinit..."), Some("SSH-2.0-RPCortex_2".into()));
        // lines before the version line are allowed
        assert_eq!(parse_greeting(b"Welcome\r\nSSH-2.0-RPCortex_2.0.814\r\n"), Some("SSH-2.0-RPCortex_2.0.814".into()));
        assert_eq!(parse_greeting(b"SSH-2.0-OpenSSH_9.6p1 Debian-4\r\n"), None);
        assert_eq!(parse_greeting(b"SSH-2.0-dropbear_2022.83\r\n"), None);
        assert_eq!(parse_greeting(b"HTTP/1.1 400 Bad Request\r\n"), None);
        assert_eq!(parse_greeting(b""), None);
        assert_eq!(parse_greeting(b"SSH-1.99-RPCortex\r\n"), None);
        // nothing odd comes through into the list
        assert_eq!(parse_greeting(b"SSH-2.0-RPCortex\x1b[31m\r\n"), Some("SSH-2.0-RPCortex[31m".into()));
        assert!(greeting_done(b"SSH-2.0-RPCortex_2\r\n"));
        assert!(!greeting_done(b"SSH-2.0-RPCor"));
        assert!(!greeting_done(b"Welcome\r\n"));
        assert!(greeting_done(&[b'x'; GREETING_MAX]));
    }

    #[test]
    fn the_hosts_of_a_network() {
        let me: Ipv4Addr = "10.1.1.5".parse().unwrap();
        let h = hosts(me, 24);
        assert_eq!(h.len(), 253);
        assert_eq!(h[0], Ipv4Addr::new(10, 1, 1, 1));
        assert_eq!(*h.last().unwrap(), Ipv4Addr::new(10, 1, 1, 254));
        assert!(!h.contains(&me) && !h.contains(&Ipv4Addr::new(10, 1, 1, 0)) && !h.contains(&Ipv4Addr::new(10, 1, 1, 255)));
        // anything wider than a /24 (a /22, a large office network): the /24 around this computer
        assert_eq!(hosts(Ipv4Addr::new(192, 168, 4, 9), 22).len(), 253);
        assert_eq!(hosts(Ipv4Addr::new(192, 168, 4, 9), 22)[0], Ipv4Addr::new(192, 168, 4, 1));
        assert_eq!(hosts(Ipv4Addr::new(192, 168, 4, 9), 25).len(), 125);
        let big = hosts(Ipv4Addr::new(172, 17, 3, 1), 16);
        assert_eq!(big.len(), 253);
        assert!(big.iter().all(|a| a.octets()[..3] == [172, 17, 3]));
        assert_eq!(hosts(Ipv4Addr::new(10, 0, 0, 1), 30), vec![Ipv4Addr::new(10, 0, 0, 2)]);
        assert!(hosts(Ipv4Addr::new(100, 101, 1, 2), 32).is_empty());
        assert!(hosts(Ipv4Addr::new(10, 0, 0, 1), 31).is_empty());
        assert!(hosts(Ipv4Addr::new(10, 0, 0, 1), 0).is_empty());
    }

    #[test]
    fn only_real_networks() {
        let l = |n: &str, ip: [u8; 4], p: u8| (n.to_string(), Ipv4Addr::from(ip), p);
        let t = targets(&[l("lo", [127, 0, 0, 1], 8), l("docker0", [172, 17, 0, 1], 16), l("wlan0", [10, 1, 1, 5], 24),
                          l("eth0", [10, 1, 1, 6], 24), l("eno1", [169, 254, 3, 3], 16), l("virbr0", [192, 168, 122, 1], 24)]);
        assert!(t.len() <= 254, "one /24, once");
        assert!(t.iter().all(|a| a.octets()[..3] == [10, 1, 1]));
        assert!(!t.contains(&Ipv4Addr::new(10, 1, 1, 6)) && !t.contains(&Ipv4Addr::new(10, 1, 1, 5)), "this computer is not asked");
        assert_eq!(t.len(), 252);
        // VPNs and tunnels, by name, in any case
        for n in ["tailscale0", "wg0", "tun0", "utun3", "zt5", "Bridge100", "cali1"] {
            assert!(!wanted(n, Ipv4Addr::new(10, 9, 9, 9)), "{n}");
        }
        assert!(wanted("wlp7s0", Ipv4Addr::new(10, 1, 1, 21)) && wanted("en0", Ipv4Addr::new(192, 168, 1, 2)));
        // the routing table's address, when no interface covers it, is a /24; one an interface covers is not added again
        assert_eq!(targets_with(&[], &[Ipv4Addr::new(192, 168, 7, 3)]).len(), 253);
        assert_eq!(targets_with(&[l("wlan0", [10, 1, 1, 5], 24)], &[Ipv4Addr::new(10, 1, 1, 5)]).len(), 253);
        assert!(targets_with(&[l("docker0", [172, 17, 0, 1], 16)], &[Ipv4Addr::new(172, 17, 0, 1)]).is_empty(), "a container bridge stays out");
        // never more than MAX_HOSTS in all
        let many: Vec<_> = (0..8).map(|i| l("eth", [10, 2, i, 1], 24)).collect();
        assert_eq!(targets(&many).len(), MAX_HOSTS);
    }

    /// A fake host on a local port: says `greeting`, then records what it is sent.
    async fn fake(greeting: &'static [u8]) -> (SocketAddr, tokio::task::JoinHandle<Vec<u8>>) {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (mut c, _) = l.accept().await.unwrap();
            c.write_all(greeting).await.unwrap();
            let mut got = vec![];
            let mut b = [0u8; 512];
            while let Ok(Ok(n)) = tokio::time::timeout(Duration::from_millis(1500), c.read(&mut b)).await {
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&b[..n]);
            }
            got
        });
        (addr, task)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn another_server_is_sent_nothing() {
        let (addr, task) = fake(b"SSH-2.0-OpenSSH_9.6\r\n").await;
        assert_eq!(probe(addr).await, None);
        assert!(task.await.unwrap().is_empty(), "something was sent to a host that is not a board");
        let (addr, task) = fake(b"220 mail ESMTP\r\n").await;
        assert_eq!(probe(addr).await, None);
        assert!(task.await.unwrap().is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_board_is_found_and_its_key_exchange_begins() {
        // It says it is a board, then answers nothing more: found, with no fingerprint,
        // and the only thing it was sent is this side's own version line and key exchange.
        let (addr, task) = fake(b"SSH-2.0-RPCortex_2\r\n").await;
        let f = probe(addr).await.expect("found");
        assert_eq!(f.version, "SSH-2.0-RPCortex_2");
        assert_eq!(f.host, "127.0.0.1");
        assert_eq!(f.fingerprint, None);
        let sent = task.await.unwrap();
        assert!(sent.starts_with(b"SSH-2.0-"), "{:?}", String::from_utf8_lossy(&sent[..sent.len().min(40)]));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn nobody_there_and_a_silent_host() {
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        assert_eq!(probe(SocketAddr::from(([127, 0, 0, 1], port))).await, None);
        // accepts but never speaks: given up on after GREETING_WAIT
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let _keep = tokio::spawn(async move { let c = l.accept().await; tokio::time::sleep(Duration::from_secs(5)).await; drop(c); });
        let t = std::time::Instant::now();
        assert_eq!(probe(addr).await, None);
        assert!(t.elapsed() < GREETING_WAIT + Duration::from_millis(500));
    }

    /// Took the connection and closed it at once: a board with both sessions in use.
    #[tokio::test(flavor = "multi_thread")]
    async fn closed_at_once_is_a_busy_board() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { let (c, _) = l.accept().await.unwrap(); drop(c); });
        let f = probe(addr).await.expect("counted");
        assert!(f.busy && f.version.is_empty() && f.fingerprint.is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn many_at_once() {
        let (a, _t1) = fake(b"SSH-2.0-RPCortex_2\r\n").await;
        let (b, _t2) = fake(b"SSH-2.0-OpenSSH_9.6\r\n").await;
        // two ports on one address are two "hosts" here: scan() takes one port, so probe them directly
        let (fa, fb) = tokio::join!(probe(a), probe(b));
        assert!(fa.is_some() && fb.is_none());
        // scan() over closed addresses returns quickly and finds nothing
        let t = std::time::Instant::now();
        let none = scan((1..=40).map(|i| Ipv4Addr::new(127, 0, 0, i)).collect(), 9).await;
        assert!(none.is_empty());
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    /// The fingerprint over the connection that read the greeting, against OpenSSH's
    /// sshd (whose greeting is not a board's, so probe() would skip it: this calls
    /// fingerprint() the way probe() does once a greeting has been read).
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "multi_thread")]
    async fn the_host_key_from_the_same_connection() {
        let k = crate::ssh::tests_support::key();
        let Some(d) = crate::ssh::tests_support::Sshd::start("scan-fp", &k) else { eprintln!("no sshd here: skipped"); return };
        let mut s = TcpStream::connect(("127.0.0.1", d.port)).await.unwrap();
        let mut buf = vec![];
        let mut b = [0u8; 256];
        while !greeting_done(&buf) {
            let n = s.read(&mut b).await.unwrap();
            assert!(n > 0);
            buf.extend_from_slice(&b[..n]);
        }
        assert!(buf.starts_with(b"SSH-2.0-OpenSSH"));
        assert_eq!(fingerprint(buf, s).await.as_deref(), Some(d.fingerprint.as_str()));
        std::thread::sleep(Duration::from_millis(200));
        assert!(!d.ran.exists(), "nothing ran");
        let log = std::fs::read_to_string(d.dir.join("log")).unwrap_or_default();
        assert!(!log.contains("Accepted") && !log.contains("Failed publickey"), "{log}");
    }

    // --- an address typed by hand ---------------------------------------------------

    #[test]
    fn a_typed_address_is_checked() {
        let ok = |h: &str, p: u32| check_target(h, p).unwrap();
        assert_eq!(ok("10.1.1.17", 22), ("10.1.1.17".into(), 22));
        // a tailnet address is an address like any other
        assert_eq!(ok("100.101.102.103", 22), ("100.101.102.103".into(), 22));
        assert_eq!(ok("  100.64.0.1 ", 2222), ("100.64.0.1".into(), 2222));
        assert_eq!(ok("vela.tail1234.ts.net", 22).0, "vela.tail1234.ts.net");
        assert_eq!(ok("vela", 22).0, "vela");
        assert_eq!(ok("Vela.Local.", 22).0, "vela.local", "case and a trailing dot do not matter");
        assert_eq!(ok("fd7a:115c:a1e0::1", 22).0, "fd7a:115c:a1e0::1");
        assert_eq!(ok("[fd7a:115c:a1e0::1]", 22).0, "fd7a:115c:a1e0::1", "brackets are taken off");
        assert_eq!(ok("1.2.3.4", 65535).1, 65535);
        let bad = |h: &str, p: u32| check_target(h, p).unwrap_err();
        assert!(bad("", 22).contains("address"));
        assert!(bad("   ", 22).contains("address"));
        assert!(bad("1.2.3.4", 0).contains("1 to 65535"));
        assert!(bad("1.2.3.4", 65536).contains("1 to 65535"));
        assert!(bad("1.2.3.4", 99999).contains("1 to 65535"));
        assert!(bad("300.1.1.1", 22).contains("not an IP address"), "{}", bad("300.1.1.1", 22));
        assert!(bad("1.2.3", 22).contains("not an IP address"));
        assert!(bad("1.2.3.4:22", 22).contains("Port box"));
        assert!(bad("vela:22", 22).contains("Port box"));
        assert!(bad("ssh://1.2.3.4", 22).contains("address only"));
        assert!(bad("1.2.3.4/24", 22).contains("address only"));
        assert!(bad("dash@1.2.3.4", 22).contains("address only"));
        assert!(bad("my board", 22).contains("not an address"));
        assert!(bad("-vela", 22).contains("not an address"));
        assert!(bad("vela..net", 22).contains("not an address"));
        assert!(bad(&"a".repeat(64), 22).contains("not an address"));
        assert!(bad("vela;rm", 22).contains("not an address"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn why_a_typed_address_is_not_a_board() {
        // refused: nothing listens
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let e = probe_address("127.0.0.1", port as u32).await.unwrap_err();
        assert!(e.contains("refused") && e.contains("ssh server on"), "{e}");
        // an SSH server that is not a board's, and a service that is not SSH at all
        let (addr, task) = fake(b"SSH-2.0-OpenSSH_9.6\r\n").await;
        let e = probe_address("127.0.0.1", addr.port() as u32).await.unwrap_err();
        assert!(e.contains("not an RPCortex board") && e.contains("OpenSSH_9.6"), "{e}");
        assert!(task.await.unwrap().is_empty(), "something was sent to a host that is not a board");
        let (addr, _t) = fake(b"220 mail ESMTP\r\n").await;
        let e = probe_address("127.0.0.1", addr.port() as u32).await.unwrap_err();
        assert!(e.contains("not an RPCortex board") && e.contains("220 mail"), "{e}");
        // a name that does not exist
        let e = probe_address("no-such-board.invalid", 22).await.unwrap_err();
        assert!(e.contains("no-such-board.invalid") && e.contains("find"), "{e}");
        // an address that is not one
        assert!(probe_address("1.2.3.4", 0).await.unwrap_err().contains("1 to 65535"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_silent_typed_address_and_a_busy_board() {
        // accepts and never speaks
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let _keep = tokio::spawn(async move { let c = l.accept().await; tokio::time::sleep(Duration::from_secs(20)).await; drop(c); });
        let t = std::time::Instant::now();
        let e = probe_address("127.0.0.1", addr.port() as u32).await.unwrap_err();
        assert!(e.contains("did not say what it is"), "{e}");
        assert!(t.elapsed() < TYPED_GREETING_WAIT + Duration::from_secs(2));
        // closes at once: both sessions in use
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { let (c, _) = l.accept().await.unwrap(); drop(c); });
        let e = probe_address("127.0.0.1", addr.port() as u32).await.unwrap_err();
        assert!(e.contains("closed it at once"), "{e}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_typed_board_that_shows_no_key_is_not_offered_for_pairing() {
        // says it is a board, then nothing: pairing needs a key to check, so this is an error here
        let (addr, _t) = fake(b"SSH-2.0-RPCortex_2\r\n").await;
        let e = probe_address("127.0.0.1", addr.port() as u32).await.unwrap_err();
        assert!(e.contains("host key") && e.contains("again"), "{e}");
    }

    /// This computer's real networks: prints every board that answers.
    /// cargo test -- --ignored real_network --nocapture
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn real_network() {
        let ifaces = interfaces();
        let addrs = targets_with(&ifaces, &route_address().into_iter().collect::<Vec<_>>());
        println!("networks: {:?}; {} addresses", ifaces.iter().filter(|(n, ip, _)| wanted(n, *ip)).collect::<Vec<_>>(), addrs.len());
        let t = std::time::Instant::now();
        let found = scan(addrs, 22).await;
        println!("{:.1} s", t.elapsed().as_secs_f64());
        for f in &found {
            println!("{} {} {}", f.host, f.version, f.fingerprint.as_deref().unwrap_or("(no host key seen)"));
        }
        assert!(!found.is_empty(), "no board answered");
    }
}
