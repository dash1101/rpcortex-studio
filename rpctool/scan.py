"""Finding boards on the network: a short look at port 22 across this computer's
own IPv4 networks.

A board with Wi-Fi runs an SSH server (`sudo ssh server on`), and that server
names itself in the first line it sends, before anything is asked of it:
"SSH-2.0-RPCortex_2". Boards do not announce themselves any other way (no mDNS),
so this connects to port 22 on every address of each network this computer is on,
reads that line, and closes. Nothing is sent: a board counts the connection
against its limit of new connections (six from one address in 30 seconds) and
logs it, but it is not a failed login and costs no key exchange.

Which networks: the interfaces' own addresses and masks (`ip` on Linux, `ifconfig`
on macOS and the BSDs), and on every system the address this computer would use to
reach anything off its network, from the routing table without a packet sent.
Where a mask cannot be read it is taken as /24, and a wider network is narrowed
to the /24 around this computer's address, so a scan stays at a few hundred
addresses and a couple of seconds. Container and VPN interfaces are left out by
name where names are known.
"""
import ipaddress
import re
import shutil
import socket
import subprocess
import sys
import threading
import time

SSH_PORT = 22
WIDEST = 24              # never more than a /24 per network
MAX_HOSTS = 1024         # and never more than this in all
WORKERS = 128            # connections in flight at once (macOS allows 256 open files)
# Interfaces that lead to containers, VMs and VPNs, not to a room with boards in it.
VIRTUAL = re.compile(r"^(docker|br-|veth|virbr|vmnet|vboxnet|lxc|lxd|cni|flannel|cali|"
                     r"tailscale|utun|zt|wg|tun|tap|podman|awdl|llw|anpi|bridge)", re.I)


# --- this computer's networks ---------------------------------------------------

def parse_ip_addr(text):
    """[(interface, IPv4Interface)] from `ip -4 -o addr show`."""
    out = []
    for line in text.splitlines():
        m = re.match(r"\s*\d+:\s*(\S+?)(?:@\S+)?\s+inet\s+(\d+\.\d+\.\d+\.\d+/\d+)", line)
        if m:
            try:
                out.append((m.group(1), ipaddress.IPv4Interface(m.group(2))))
            except ValueError:
                pass
    return out


def _mask_bits(mask):
    """A netmask as 0xffffff00 (BSD ifconfig) or 255.255.255.0, as a prefix length."""
    mask = mask.strip()
    try:
        if mask.lower().startswith("0x"):
            n = int(mask, 16)
        else:
            n = int(ipaddress.IPv4Address(mask))
    except ValueError:
        return None
    bits = bin(n).count("1")
    # Only a contiguous mask is one.
    if n != ((0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF if bits else 0):
        return None
    return bits


def parse_ifconfig(text):
    """[(interface, IPv4Interface)] from `ifconfig` (macOS, the BSDs, net-tools)."""
    out = []
    name = None
    for line in text.splitlines():
        m = re.match(r"^([A-Za-z0-9_.:-]+?):?\s+(?:flags|Link)", line)
        if m:
            name = m.group(1).rstrip(":")
        m = re.search(r"inet (?:addr:)?(\d+\.\d+\.\d+\.\d+)\s.*?(?:netmask|Mask:)\s*(\S+)", line)
        if m:
            bits = _mask_bits(m.group(2))
            if bits is None:
                continue
            try:
                out.append((name or "?", ipaddress.IPv4Interface("{}/{}".format(m.group(1), bits))))
            except ValueError:
                pass
    return out


def _run(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def interfaces():
    """[(interface, IPv4Interface)] as the system lists them; [] where it cannot."""
    if sys.platform.startswith("win"):
        return []                  # ipconfig's words are translated; route_address() covers it
    if shutil.which("ip"):
        found = parse_ip_addr(_run(["ip", "-4", "-o", "addr", "show"]))
        if found:
            return found
    if shutil.which("ifconfig") or sys.platform == "darwin":
        return parse_ifconfig(_run(["ifconfig"] if shutil.which("ifconfig") else ["/sbin/ifconfig"]))
    return []


def route_address():
    """The address this computer reaches other networks from. A UDP socket's
    connect() sends nothing; it only asks the routing table."""
    for probe in ("10.255.255.255", "192.0.2.1"):
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect((probe, 9))
            a = s.getsockname()[0]
            if a and not a.startswith("0."):
                return a
        except OSError:
            pass
        finally:
            s.close()
    return None


def host_addresses():
    """Every IPv4 address the system resolves this computer's own name to."""
    try:
        return [a for a in socket.gethostbyname_ex(socket.gethostname())[2]]
    except OSError:
        return []


def networks(ifaces=None, extra=(), widest=WIDEST):
    """The networks to look at, as [(IPv4Network, {own addresses})], each at most a
    /`widest`, with loopback, link-local, single-address and virtual interfaces
    left out and each network once. `extra` are addresses known some other way
    (the routing table, the host name), taken as /24 unless an interface already
    covers them."""
    ifaces = interfaces() if ifaces is None else ifaces
    out, seen = [], {}

    def add(iface):
        ip = iface.ip
        if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
            return
        net = iface.network
        if net.prefixlen >= 31:
            return                 # a point-to-point or single address: nobody else on it
        if net.prefixlen < widest:
            net = ipaddress.IPv4Interface("{}/{}".format(ip, widest)).network
        if net not in seen:
            seen[net] = set()
            out.append((net, seen[net]))
        seen[net].add(ip)           # this computer, perhaps twice (cable and Wi-Fi)

    for name, iface in ifaces:
        if VIRTUAL.match(name or ""):
            continue
        add(iface)
    for a in extra:
        if not a:
            continue
        try:
            ip = ipaddress.IPv4Address(a)
        except ValueError:
            continue
        if any(ip in n for n, _own in out):
            continue
        if any(ip == i.ip for name, i in ifaces if VIRTUAL.match(name or "")):
            continue               # the host name resolved to a container bridge
        add(ipaddress.IPv4Interface("{}/24".format(ip)))
    return out


def local_networks(widest=WIDEST):
    return networks(extra=[route_address()] + host_addresses(), widest=widest)


def hosts_of(nets, limit=MAX_HOSTS, skip=()):
    """The addresses to try, in order, without this computer's own and at most `limit`."""
    skip = set(str(s) for s in skip)
    for _net, own in nets:
        skip.update(str(o) for o in (own or ()))
    out = []
    for net, _own in nets:
        # A /31 or /32 named with --subnet is its addresses (hosts() leaves a /32
        # empty on older Pythons).
        for h in (list(net) if net.prefixlen >= 31 else net.hosts()):
            a = str(h)
            if a in skip:
                continue
            out.append(a)
            if len(out) >= limit:
                return out
    return out


def parse_subnet(text):
    """--subnet: 192.168.1.0/24, or one address."""
    try:
        if "/" in text:
            net = ipaddress.IPv4Network(text, strict=False)
        else:
            net = ipaddress.IPv4Network(text + "/32")
    except ValueError:
        raise ValueError("{} is not an IPv4 network (192.168.1.0/24) or address".format(text))
    return net


# --- the greeting ---------------------------------------------------------------

def parse_greeting(data):
    """The SSH version line in what a server sent first, as
    {"line", "proto", "software", "comment"}; None when there is none.
    RFC 4253 lets a server send other lines before it."""
    for raw in data.split(b"\n"):
        line = raw.rstrip(b"\r").decode("ascii", "replace")
        if not line.startswith("SSH-"):
            continue
        rest = line[4:]
        proto, _, rest = rest.partition("-")
        software, _, comment = rest.partition(" ")
        if not proto or not software:
            return None
        return {"line": line, "proto": proto, "software": software, "comment": comment}
    return None


def is_rpcortex(greeting):
    return bool(greeting) and greeting["software"].startswith("RPCortex")


# What probe() found at an address.
OPEN = "ssh"            # an SSH server, with its greeting
CLOSED = "closed"       # took the connection and closed it at once, saying nothing: what
                        # a board does with both its SSH sessions in use, or while it
                        # turns quick reconnects away (sshd.cpp, accept_one)
SILENT = "silent"       # took the connection and said nothing (not a board)
NOTHING = None


def probe(host, port=SSH_PORT, timeout=1.0, read_for=None):
    """(state, greeting) for host:port. The connection is closed as soon as the
    version line is in; nothing is sent."""
    read_for = timeout * 2 if read_for is None else read_for
    try:
        s = socket.create_connection((host, port), timeout=timeout)
    except (OSError, ValueError):
        return NOTHING, None
    try:
        s.settimeout(0.25)
        buf = b""
        end = time.monotonic() + read_for
        while time.monotonic() < end and len(buf) < 4096:
            try:
                d = s.recv(1024)
            except socket.timeout:
                continue
            except OSError:
                break
            if not d:
                if not buf:
                    return CLOSED, None
                break
            buf += d
            g = parse_greeting(buf)
            if g:
                return OPEN, g
        return SILENT, parse_greeting(buf)
    finally:
        try:
            s.close()
        except OSError:
            pass


def scan(hosts, port=SSH_PORT, timeout=1.0, workers=WORKERS, prober=None):
    """{host: (state, greeting)} for every host that took a connection on `port`.
    The hosts are tried `workers` at a time."""
    prober = prober or probe
    hosts = list(hosts)
    found = {}
    lock = threading.Lock()
    it = iter(hosts)

    def work():
        while True:
            with lock:
                try:
                    h = next(it)
                except StopIteration:
                    return
            state, g = prober(h, port, timeout)
            if state is not NOTHING:
                with lock:
                    found[h] = (state, g)

    threads = [threading.Thread(target=work) for _ in range(min(workers, len(hosts)))]
    for t in threads:
        t.daemon = True
        t.start()
    for t in threads:
        t.join()
    return found
