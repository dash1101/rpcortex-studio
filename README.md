# RPCortex Studio

<p>
  <a href="https://github.com/dash1101/rpcortex-studio/releases/latest"><img src="https://img.shields.io/github/v/release/dash1101/rpcortex-studio?label=Latest%20Release&color=2dd4be" alt="Latest release"></a>
  <a href="https://github.com/dash1101/rpcortex-studio/actions/workflows/ci.yml"><img src="https://github.com/dash1101/rpcortex-studio/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://discord.gg/hcEWwSNDBa"><img src="https://img.shields.io/badge/chat-Discord-5865F2" alt="Discord"></a>
</p>

[RPCortex](https://github.com/dash1101/RPCortex), the OS ·
**RPCortex Studio**, the tools for the computer ·
[RPCortex-repo](https://github.com/dash1101/RPCortex-repo), the packages ·
[rpc.phylaxlabs.app](https://rpc.phylaxlabs.app)

The computer's side of an [RPCortex](https://github.com/dash1101/RPCortex) v2
device. It talks to the device over its USB serial console using the link
protocol ([LINK.md](https://github.com/dash1101/RPCortex/blob/main/LINK.md)),
so it is a real connection and not a wrapper that types commands: files move
both ways with a SHA-256 check, commands come back with their exit status, and a
board with no network of its own can borrow this computer's connection.

Three ways to use it on a computer, and an app for Android ([below](#on-android)):

- **RPC Studio for the desktop** ([below](#the-desktop-app)), a window with the
  device, its files, packages, firmware and a terminal, in Orbit's themes. The same
  page runs in a browser at [rpc.phylaxlabs.app/studio](https://rpc.phylaxlabs.app/studio/).
- **`rpcortex-studio`** with nothing after it opens the full-screen app (`rpc
  tui`): the device, its files, packages, firmware, logs and tasks, and a
  terminal.
- **`rpcortex-studio <command>`**, or `rpc <command>` when installed with pip, is
  the command-line tool: `exec`, `put`, `get`, `install`, `backup`, `flash`,
  `term` and the rest, listed below.

Linux, macOS and Windows. It falls back to the prompt on firmware from before
link mode.

## Installing

**A single program.** Each [release](https://github.com/dash1101/rpcortex-studio/releases)
has one file per system (`rpcortex-studio-linux-x64`,
`rpcortex-studio-macos-arm64`, `rpcortex-studio-windows-x64.exe`) and a
`SHA256SUMS` to check it against. Nothing else to install.
[Orbit](https://github.com/dash1101/orbit) installs and updates it for you.

**With Python** (3.8 or later; two dependencies, pyserial and cryptography):

```
pip install git+https://github.com/dash1101/rpcortex-studio
```

That puts `rpc`, `rpc-tui` and `rpcortex-studio` on the PATH. On Windows,
`rpc tui` also needs `pip install windows-curses`. Without installing anything,
from a checkout:

```
pip install pyserial cryptography
python3 rpc.py info          # or: python3 -m rpctool info
```

## The desktop app

`web/` is the device tool as a page: Home, Connect, Terminal, Files, Run, Packages,
Firmware, Device, Image and Settings, over the same link protocol (`web/js/link.js`), drawn
the way Orbit is (titled boxes, a rail of tiles, a status line, and Orbit's themes). In Chrome or
Edge it uses Web Serial; the RPCortex site serves a copy
(`tools/sync-studio.sh` in the site's repository copies it from here, to rpc.phylaxlabs.app/studio/).

`desktop/` puts that page in a window of its own, with Tauri (Rust and the system's
own web view, so the program is a few megabytes). The web views have no Web Serial,
so the app gives the page the computer's serial ports through
`web/js/tauriserial.js`, in Web Serial's shape: the page above it is the same file
in both places. The app also reaches a board over Wi-Fi, which a browser cannot
([below](#without-a-cable)). Each release has an installer per system:
`rpcortex-studio-desktop-linux-x64.deb` and `.AppImage`,
`rpcortex-studio-desktop-windows-x64-setup.exe` and `rpcortex-studio-desktop-macos-arm64.dmg`.
They are not signed with a platform certificate yet, so Windows and macOS ask once
before the first run. On Linux the account needs to be allowed to open a serial port, as with any serial
program. Either it is in the `dialout` group (or `uucp`, by distribution), or the app's
**Fix access** button does it: when a port is refused for lack of permission, the app says so
(and does not blame another program) and offers to write a udev rule,
`/etc/udev/rules.d/60-rpcortex.rules`, that gives the logged in account the boards
made by Raspberry Pi (`2e8a`, RPCortex and BOOTSEL), Espressif (`303a`) and WCH (`1a86`, the
CH343 chip on ESP32-S3 boards) at once, with no logging out. It asks for the password through
the system's own window (`pkexec`) and runs nothing else as root. Deleting the file undoes it.
On Windows no such setup exists: a COM port opens without it (the one exception is the
CH343 driver on an older Windows, for an ESP32-S3 board's second port).

What the page is allowed is kept small. It can call the serial commands (list ports,
open one, write, set DTR and RTS, close), the Wi-Fi ones (this computer's public
key, the paired boards, find boards on the network, open one of them, write, close),
read and change its settings, say which kind of device is connected (for Dot, below), and save a file through the system's Save dialog. A
port can be opened only by a path the system lists as a serial port, and an SSH
connection only once the board has shown the host key pinned for it: a paired
board's, or, to pair one found on the network, the key the person was shown and
checked. The SSH connections are the app's, not the page's: the page's
content security policy still lets it load only its own files and reach only the
RPCortex release files (`raw.githubusercontent.com`); xterm.js ships inside it
(`web/vendor/xterm`, the same files as the pinned CDN copy, checked against the same
hashes). For Wi-Fi the app keeps its SSH key and the paired boards in its data
folder (`ssh_key`, readable by the account only, and `wifi-boards.json`); the
private key never goes to the page.

Its settings (the look, the theme and custom themes, the account to log in as, reconnecting to the last board
at start, animations, and telling Dot about devices) are on the Settings tile, and live in the file the terminal
program uses too, `rpc-tui/config.json` in the system's settings folder
(`~/.config` on Linux, `~/Library/Application Support` on a Mac, `%APPDATA%` on
Windows). Orbit's settings for RPCortex Studio change the same file, and a running
app picks a change up within a few seconds. Started with `--theme <name>` (as Orbit
does when it opens it in Orbit's theme), it uses that theme until one is chosen, unless a look other
than TUI is.
There is one window: starting the app while it is already open (from the apps menu or
from Orbit) brings the open window forward, restored if it was minimized, and a `--theme` given
the second time changes the theme of the open one.
In a browser the settings stay in that browser.

**Tell Dot about my devices** (`tell_dot`, on unless switched off) is for Dot, a cat that lives on
the desktop as a program of his own: when a device connects or goes, the app says so to him, and
he can light up and hop onto its window. He hears the kind of device (`d2`, `d1`, `rpcortex` or
`other`), that it is there or gone, and the window's place and size where the system gives them
(X11, Windows and macOS; not Wayland). Nothing else: no names, serial numbers, addresses, accounts
or files. It goes over a socket or named pipe of the same account on this computer, after checking
that the other end runs as that account, and never over a network. Without him nothing is tried
unless a device is connected, and nothing waits for him
(`desktop/src-tauri/src/dot.rs`, `web/js/dot.js`). A D1 is recognised once Home has read
the board's packages, since the board itself is a Pico 2 W.

On Linux the window takes the app's
id, `app.novalabs.rpcstudio`, as its Wayland app id and X11 class, which is what
the desktop matches to the apps-menu entry and its icon.

If it is slow to open, `RPC_STUDIO_TIMING=1 rpc-studio` prints where the time goes on its
standard error: when the program began, the window was made, the page loaded, the first
paint happened, the first port scan started and the Home screen was drawn, in milliseconds.
On a development machine that is about half a second in all, most of it the web view
starting; a much larger number in one of those places says where to look.

Building it needs Rust, Node (for the Tauri CLI) and, on Linux, the WebKitGTK 4.1
development package:

```
cd desktop/src-tauri
cargo test                                   # serial over a pseudo-terminal; SSH against a local sshd
npx @tauri-apps/cli@2.12.6 dev               # run it
npx @tauri-apps/cli@2.12.6 build             # an installer for this system
```

With a board attached, `RPC_TEST_PORT=<its port> cargo test -- --ignored` checks
it is listed and answers, and `RPC_TEST_PORT=<its port> cargo run --example e2e`
(under `xvfb-run` without a display) runs the real app against it: the page
`web/test/desktop/e2e.html` enters link mode, sends and fetches 64 KB, loads the
terminal, and checks the content policy and the port check refuse what they should.
With `RPC_TEST_WIFI=1` as well, and the board on Wi-Fi, it runs
`web/test/desktop/wifi-e2e.html` instead: pairs the board over that cable, connects
over Wi-Fi, runs `ver`, sends and fetches 64 KB, checks that another host key and an
unpaired board are refused, and takes the key off the board again. `RPC_TEST_KEEP=1`
leaves it paired, for `RPC_TEST_UI=1`, which clicks through the Wi-Fi buttons in the
real page. With no cable at all, `RPC_TEST_NET=<address> RPC_TEST_USER=<account>
RPC_TEST_PASSWORD=<its password> cargo run --example e2e` finds the boards on the
network, pairs that one through the pairing window, connects with the key, runs a
command, and takes the key off again. `cargo run --example shots` takes screenshots
of the real window.

A release tag `vX.Y.Z` must match both `rpctool/__init__.py` (`__version__`) and
`desktop/src-tauri/Cargo.toml` (`version`): the release checks each and stops if
either differs.

The page has five looks, chosen in Settings: **RPC** (the default, like rpc.phylaxlabs.app),
**Phylax** (the same family in red), **D1** (the Phylax D1's one-color screen), **D2** (the Phylax
D2's interface, in any of its seven colors) and **TUI** (the look Studio had before, with its themes).
RPC, Phylax and D2 come in dark and light and follow the system unless told otherwise. The pages,
the keys and what everything does are the same in all five; `t`, or the tag at the top, steps through
the variants of the look in use. Somebody who had chosen a theme before there were looks keeps it, in
TUI; so does an app opened with `--theme` while no look has been chosen. A look chosen in Studio wins
over a theme from Orbit. The choice is `look`, `scheme` and `d2_color` in the settings file; the
terminal program does not use them.

There is one set of markup. `web/css/style.css` is the page and the TUI look, `web/css/looks.css`
the other four, mostly as values (colors, letters, how round a box is), and `web/js/looks.js` the
list and the rule for who gets which. A new page made of the usual parts works in all five. What
comes from the devices is generated by `tools/looks_assets.py`: the D1's letters and icons, the D2's
icons and colors. The fonts are in `web/fonts` with their licenses, and nothing is fetched: Bricolage
Grotesque, Instrument Sans and JetBrains Mono (SIL Open Font License), and the D1's 5 by 7 letters,
whose shapes are those of [petabyt/font](https://github.com/petabyt/font) (MIT), with eight of our own.

The TUI look's colours, like the phone app's, come from `rpctool/tui/themes.py`:
`python3 tools/theme_css.py` writes `web/css/themes.css`.

The icons and the way the page moves each live in one place, so another app can take them from
there: `web/js/icons.js` holds the icon set (the rail and the Home tiles; plain SVG path data on a
24 grid, every path drawn for this project and under this repository's licence, none taken from a
third-party set), and `web/css/tokens.css` holds every duration, stagger step and easing curve, named
for what it is for (`--dur-fast`, `--dur-enter`, `--stagger`). Nothing else writes a path or a
timing out; a test checks it. Orbit's own icon set and timings were not available to read when this
was made, so the names and values are this project's and are meant to be matched to Orbit's by
changing those two files.

In the TUI look the theme is chosen from one dropdown in Settings: following the system, the nine built-in
themes, and any custom ones. **Duplicate and edit** copies the chosen theme, opens its fourteen
colour roles (the ones every theme has, `bg` to `sel`) for editing with the page showing each
change as it is made, and keeps the copy under a name of its own. A custom theme is stored in the
same settings file as everything else (`rpc-tui/config.json`): `custom_themes` maps a name to
`{"base": <a built-in theme>, "colors": {<role>: "#rrggbb"}}` and `custom_theme` names the chosen
one, with `theme` then holding its `base`. A program that does not know custom themes, the
terminal program for one, reads a built-in name there as it always has and draws that. Up to 16
custom themes are kept, with names of up to 32 characters. The page and the app each check the
same rules, and a test keeps the role names and the built-in names the same in `themes.py`, the
page's `themes.js` and the app's `config.rs`.

## Without a cable

### Over Wi-Fi, in the desktop app

The desktop app reaches a Pico W or Pico 2 W on the same network over SSH, the way
the phone app does, on firmware v2.0.700 or later (LINK.md, "Over SSH", in the
RPCortex repository).

1. Pair it once, in one of these ways:
   - **With no cable**: on the Connect tab, **Find boards on this network**. The app
     knocks on port 22 across this computer's own networks (a /24 at most, leaving out
     container and VPN interfaces, the same rules as `rpc devices`) and lists every
     board whose SSH server greets as RPCortex, with its host key's fingerprint, in a
     second or two. It sends nothing to anything else. **Pair** shows that
     fingerprint in full: check it against `ssh server fingerprint` on the board, then
     type the account and its password. The app signs in with them once, only to that
     host key, gives the board this computer's key for that account, and closes that
     session. The password is not kept.
   - **Over the cable**: open the Device tab and choose **Pair this computer for
     Wi-Fi**. The board needs to be on Wi-Fi; pairing switches its SSH server on if
     it is off (that needs sudo).

   - **By its address**: when a scan does not reach the board (another network, or a
     tailnet), type its IP address or name in **Add by address** on the same tab, and
     the port if it is not 22. A tailnet address (`100.x.y.z`) works, as does a MagicDNS
     name, since the board's SSH server is reachable on it. The app looks at that one
     address the way the scan looks at each, with a few seconds to answer, and says
     which of these it was when it fails: nothing there, the port refused, a service
     that is not an RPCortex board, or a board that showed no host key. Then it is paired
     exactly as a scanned board is, with the fingerprint shown to check. A board paired
     at a name or a tailnet address keeps it: a scan that sees the same board on the
     local network does not move the pairing to the local address.

   In each case the board takes this computer's SSH key for the account
   (`~/.ssh/authorized_keys`), and the app keeps the board's address, port and SSH
   host key. The board's SSH server needs to be on (`sudo ssh server on`) for it to
   be found.
2. From then on, **Connect over Wi-Fi** on the Connect tab, cable or not. There is
   no login to type: the key signs in as the paired account. A paired board that the
   scan finds at a new address has its pairing moved there.

The board is known by its host key, pinned at pairing: anything else
at that address is turned away during the key exchange, before this computer's key
is offered or a byte of the link is sent. Files, Run, Packages and Device work over
it; the Terminal does not, since the board runs link mode only on that connection.
**Change address** fixes the address if the board's changed; pairing again does too.
**Forget** with the board on the cable takes this computer's key off it; otherwise
the key stays there until it is removed from `~/.ssh/authorized_keys`.

A browser cannot open an SSH connection or look around the network, so the browser
tool offers Bluetooth instead, and says so.

### Over Bluetooth, in a browser

The browser tool can reach a Pico W or Pico 2 W over Bluetooth, in Chrome, Edge and
other Chromium browsers on Windows, macOS, ChromeOS and Android (on Linux, where the
browser has Web Bluetooth switched on). Firefox and Safari do not have Web Bluetooth.

1. Connect over the cable, open the Device tab, and choose **Pair this browser**. It
   asks for the account's password and sends it to the board over the cable only.
2. Switch the board's link on, once: **Turn the Bluetooth link on** there, or
   `sudo bt link on` at its prompt. It stays on across restarts.
3. From then on, **Connect over Bluetooth** on the Connect tab, cable or not.

Files, Run, Packages and Device work over it; the Terminal does not, since the board
runs link mode only on that connection. The channel is the board's own (LINK.md,
"Over Bluetooth", in the RPCortex repository): the key pairing hands back is kept by
the browser as a key that can be used but not read out of it, every connection makes
fresh session keys, and nothing secret ever goes over the air. `bt link list` on the
board shows the paired browsers, `bt link revoke <id>` removes one, and **Forget**
on the Connect tab removes it from the browser. The hosted copy on rpc.phylaxlabs.app
keeps its pairings under that site's address.

The desktop app has no Bluetooth: the system web views it uses do not offer Web
Bluetooth. It has Wi-Fi instead (above). `web/test/ble-e2e.js` drives the link from Linux with Deno and BlueZ.

## On Android

The same connection, from a phone or tablet: the device and its health, files both
ways, packages, the firmware, and a command line, in Orbit's themes. Plug the board
into the phone's USB-C port (or through a USB OTG adapter) and Android offers to
open the app; it powers the board too.

On the phone it is called RPC Studio. A board on firmware v2.0.700 or later can also
be reached over Wi-Fi: pair it once over the cable (its device tab), and the phone
connects to it over SSH from then on, with a key of its own and the board's host
key pinned at pairing (LINK.md, "Over SSH", in the RPCortex repository).

Each release has `rpcortex-studio-android.apk`, listed in `SHA256SUMS` with the rest.
It needs Android 8.0 or later. Orbit for Android installs and updates it, and the app
can update itself from Settings: it downloads the latest release's APK, checks it
against that release's `SHA256SUMS` and against itself (same app, newer version),
and hands it to Android, which asks before installing. The app talks to the board with its own small USB
serial driver, since Android has none an app can use; the rest of it is the same
link protocol client as here, in Kotlin (`android/core`), tested against the same
mock device and against a real board.

Its colours come from `rpctool/tui/themes.py`: `python3 tools/theme_kt.py` writes
`Theme.kt` from it, and the tests fail when the two disagree.

Building it: `cd android && ./gradlew :app:assembleDebug` (needs the Android SDK;
`android/local.properties` names it). `./gradlew :core:test` runs the link client's
tests on any computer, with Python for the mock device; with `RPC_PORT` (and
`RPC_PASSWORD`) set they also drive a real board on that serial port.

## Finding the device

With one board plugged in there is nothing to configure: `rpc` looks for a USB
serial port from Raspberry Pi (vendor 0x2E8A) that names itself RPCortex. With
several it lists them and asks. To choose one yourself, use `--port` or set
`RPC_PORT`:

```
rpc --port /dev/ttyACM0 info           # Linux
rpc --port /dev/cu.usbmodem1101 info   # macOS
rpc --port COM5 info                   # Windows
export RPC_PORT=/dev/ttyACM0
```

When the device is at a login prompt, `--user NAME` logs in; the password is
asked for, or read from `RPC_PASSWORD`. Without `--user` nothing is typed at the
prompt and `rpc` says what it found.

## sudo

On firmware with link protocol 2, installing a package, changing anything in
`/os` or `/etc` (`put`, `rm`, `mkdir`, `mv` there, and `restore`) and reading the
account file or the keys (`get`, `cat`) need sudo, which
asks for the signed-in account's password (PERMISSIONS.md). `rpc` asks for it the
first time the device says so, sends it with `AUTH` (LINK.md) and repeats the
request; a typed password that is wrong is asked for again, three times at most.
`RPC_PASSWORD`, when it is set, is used instead of asking, and tried once.
`--sudo` gives it before anything else, so a long job is not stopped half way to
ask. `rpc exec` runs the line as written: `rpc exec "sudo pkg remove gps"`.
Firmware without sudo is never asked.

## The network bridge

A Pico or Pico 2 has no radio, and a Pico 2 W can be built without Wi-Fi. On those
boards (firmware with link protocol 3), `rpc` lends the device this computer's
connection while it is attached. On a Pico, in `rpc term`:

```
root@vela:/> sudo pkg install greet
Password for root, to run 'pkg install' ••>  ••••••
[:] No package list yet; fetching it first.
[:] Fetching package lists...
    ...
[:] Installing greet 1.0
[@] Checksum verified.
[@] Installed greet 1.0 (1436 bytes).
```

That just works; so do `pkg update`, `update check`, `sudo update install`, `wget`,
`curl` and `runurl`, at the prompt in `rpc term` or as `rpc exec "sudo pkg install
greet"`. The device asks, `rpc` fetches the URL with this computer's network,
checks HTTPS against this computer's trusted certificates, follows redirects, and
sends the body back over the cable one acknowledged chunk at a time. Each request
is logged on stderr (`[rpc] bridge: GET https://...`), with a progress bar outside
the terminal.

It is on by default, and `rpc` decides what is fetched:

- only `http` and `https`, on every redirect too; never a file on this computer;
- not this computer itself (`localhost`, `127.0.0.1`, `::1`) or a link-local
  address (`169.254.x.x`, where cloud machines keep their credentials), unless
  named with `--bridge-allow`; a package on the device has no business reaching
  the services on this computer. Other machines on the local network are
  fetched like any other host; `--bridge-allow` narrows that too;
- `--bridge-allow raw.githubusercontent.com` (repeat it, or a comma list;
  `.example.com` covers the subdomains) fetches only from those hosts;
- `--bridge-max 2M` caps one download (8 MB unless told);
- `--no-bridge` turns it off, and the device says it has no network.

In `rpc term` the bridge's traffic never reaches the screen, and what is typed
while a download runs is held and sent when it ends; Ctrl+C goes straight
through and stops it. Only commands run at the console use the bridge: a `bg`
job or a service on the device gets no network. A board with Wi-Fi of its own
never asks. LINK.md, "The network bridge", has the protocol.

Every command leaves the device at its normal prompt when it finishes,
including after an error or Ctrl+C. Lines the device's background services
print while `rpc` works are shown on stderr as `[device] ...`; `-q` hides them
and the progress bars.

## Every board at once

`rpc devices` (or `rpc list`) lists every board this computer can reach, numbered:

```
$ rpc devices
Looking for boards on 192.168.1.0/24 (253 addresses)...
#   VIA  PORT / ADDRESS  BOARD    FIRMWARE       ACCOUNT
1   usb  /dev/ttyACM0    pico2    v2.0.823-beta  dash     RPCortex  serial CA1AD872F9D9CC80
2   esp  /dev/ttyACM4    -        -              -        USB Single Serial (CH343, maybe an ESP32)  serial 5A4B073339
3*  ssh  192.168.1.40    -        -              root     SSH-2.0-RPCortex_2
```

- **On USB**, every RPCortex console and every USB-serial chip an ESP32 may sit behind
  (a CH343, CP210x and the like), from what the USB descriptors say. No port is opened:
  asking a board what it is means typing at its console, which would stop whatever it is
  running or type into its login prompt. A port another program has open says so
  (`in use (esptool, pid 4242)`, on Linux).
- **On the network**, the boards with Wi-Fi and their SSH server on. Boards do not announce
  themselves, but their SSH server greets every connection with `SSH-2.0-RPCortex_2`
  before anything is sent to it, so `rpc` connects to port 22 on each address of the
  networks this computer is on, reads that line and closes, about two seconds for a
  home network. A board counts each of these against its limit of new SSH
  connections (six in 30 seconds from one address), so it is a look, not a watch.
  `--subnet 192.168.1.0/24` looks somewhere else, `--no-scan` not at all,
  `--timeout` gives each address longer to answer.
- **Remembered**: every board `rpc connect` opened, with the account used, and what rpc
  saw about it (the board, firmware and account from `rpc info` and the other commands,
  or from the console's prompt and `ver`). They are kept in `devices.json` in rpc's
  settings folder (beside the TUI's), and listed even when not found now. A USB board is
  known by its serial number, so it is the same board on whichever port it comes back.

`--json` gives the same list to a script.

`rpc connect` opens one: `rpc connect 3`, a name (`rpc connect CC80`, a piece of a serial
number, or a board name), an address (`rpc connect root@192.168.1.40`,
`192.168.1.40:2222`) or a port. With nothing named it lists them and asks, and plain `rpc`
in a terminal does the same. The board chosen last time is the default (`*`), so Enter
opens it again.

- **A USB board** opens its console, as `rpc term` does (Ctrl+] leaves). When it
  restarts (`reboot`, `update`) the terminal waits for it to come back, on whichever port,
  and carries on (`--wait` seconds, 120 by default).
- **An ESP32** on its USB-serial chip opens the same way, without resetting it. Its port
  stays open through a restart, so the terminal says the board restarted and carries on.
  On Linux, a port another program has open (esptool, mid-flash) is left alone;
  Windows lets only one program open a port in any case.
- **A network board** is an SSH login through the system's `ssh`, as `rpc ssh` does,
  logging back in by itself after a restart. The account is asked for, the one used last
  time being the default (`-u` names one), and the board asks for the password itself.
  `-o` passes an option to `ssh` (`-o StrictHostKeyChecking=accept-new`).

## SSH to a wired board

A board plugged in by USB has no network address of its own: the network belongs to the
computer it is plugged into. That computer's SSH server can stand in for it. `rpc gateway`
turns one SSH login on the computer into a terminal on the board, and nothing else:

```
# on the computer the board is plugged into, in ~/.ssh/authorized_keys (one line):
command="rpc gateway E665983523988936",restrict,pty ssh-ed25519 AAAA... you@laptop
```

```
ssh -t you@that-computer
```

`E665983523988936` is the board's serial number (`rpc ports` lists it; a piece of it is
enough), and the key is the one you log in with from elsewhere. `restrict` turns off
port forwarding and everything else for that key, and `command=` means the key can do
nothing but this.

- **The board still asks who you are.** Every session starts at the board's own login
  prompt and ends logged out, whatever was left signed in before.
- **One at a time.** The gateway takes the port for itself: a second SSH session, `rpc exec`
  or the desktop app is told the board is in use until the first one leaves.
- **Online through the computer.** Like `rpc term`, it offers the board this computer's
  connection, so `wget`, `pkg` and `update` work from the SSH session on a board with no
  Wi-Fi.
- `Ctrl+]` leaves; so does closing the SSH connection, which logs the board out and lets
  the port go.

A board with Wi-Fi (a Pico W or Pico 2 W) has an SSH server of its own (`sudo ssh server
on`) and does not need this.

## Commands

Each has `--help`. The exit status is 0 on success and 1 on failure; `exec`
returns the command's own status, 124 when `--timeout` ran out, and 130 after
Ctrl+C.

| Command | Example |
|---|---|
| `ports` | `rpc ports` lists RPCortex devices and any BOOTSEL drive. |
| `devices` (or `list`) | `rpc devices` lists every board this computer can reach, on USB and on the network, and the ones it remembers ([above](#every-board-at-once)). |
| `connect` | `rpc connect 2` opens a board from that list: its console over USB, or an SSH login over the network. Plain `rpc` in a terminal lists them and asks. |
| `info` | `rpc info` shows the firmware, board, account, memory and storage. |
| `term` (or `shell`) | `rpc term` is an interactive terminal on the console. Ctrl+] quits. |
| `ssh` | `rpc ssh root@192.168.1.40` is the system's `ssh`, which logs back in by itself when the board restarts (`reboot`, `update`): the board ends the session saying so, and this waits for it to come back. Arguments after the target go to `ssh` (`rpc ssh root@board -p 2222`). |
| `exec` | `rpc exec "ls /home ; df"` runs a line through the device's shell. `--timeout 10` sends Ctrl+C after ten seconds. |
| `ls` | `rpc ls /home/root` |
| `stat` | `rpc stat /os/registry.cfg` |
| `put` | `rpc put notes.txt /home/root/` sends a file; `rpc put -r site /home/root/site` sends a folder. The default destination is `/<name>`. |
| `get` | `rpc get /home/root/notes.txt`; `rpc get -r /home/root backup-of-root` |
| `rm` | `rpc rm /tmp/old.txt`; `rpc rm -r /home/root/scratch` |
| `mkdir` | `rpc mkdir -p /home/root/a/b` |
| `mv` | `rpc mv /home/root/a.txt /home/root/b.txt` |
| `cat` | `rpc cat /etc/startup.cfg` |
| `install` | `rpc install build/apps/greet.app` installs a package file. `rpc install calc` downloads `calc` from the package repository on this computer, checks it against the SHA-256 in the index, and installs it, so the device needs no network. `rpc install --list` shows what the repository offers; `--index` points at another one. A package that comes in several builds is sent as the one build the board runs (below). |
| `fetch` | `rpc fetch https://example.com/data.csv /home/root/` downloads on this computer and sends the file. |
| `wget` | `rpc wget https://example.com/data.csv` has the device download it itself, over its own network or, on a board without one, this computer's (the bridge). |
| `backup` | `rpc backup device.zip` copies `/home`, `/etc`, `/usb` and everything else a person put on the device into a zip (or a folder). `/os`, `/tmp` and `/sd` are left out, and the summary says so. `--with-packages` adds the installed packages. `--with-system` adds the settings and saved Wi-Fi networks, the accounts, the device key and the SSH host key, read with sudo. Keep a backup like that as safe as the device. |
| `restore` | `rpc restore device.zip` puts it back and reinstalls any packages it holds. `--dry-run` says what it would do. System files are put back only after a question that names each one (`--yes` answers it, `--skip-system` leaves them), and then the device restarts without saving, since a plain `reboot` would write its settings back over them. |
| `unlock` | Opens the lock of a Phylax D2 that trusts this computer and allows it ([below](#a-computer-the-device-trusts)). |
| `trust` | `rpc trust pair` asks a Phylax D2 to trust this computer; `rpc trust` says how it stands, `rpc trust forget` drops it here ([below](#a-computer-the-device-trusts)). |
| `reboot` | `rpc reboot --wait` restarts the device and waits for the port to return. |
| `log` | `rpc log` prints the device's log (`logdump`). |
| `ps` | `rpc ps` lists its tasks. |
| `flash` | `rpc flash out/rpcortex-v2-pico2_w.uf2` resets the board into BOOTSEL (by opening the port at 1200 baud), waits for its drive, checks the image is for that chip, and copies it on. The firmware is replaced and the files are kept. `rpc flash latest` downloads the board's image from the latest release instead and checks it against the release's SHA-256 first: the `.uf2` for a Pico, and for an ESP32-S3 the whole-flash `.factory.bin`, written at offset 0 with esptool after a backup. Which board is worked out from what is plugged in, or given with `--board`; `--releases` reads the release from another URL or a folder. |
| `image` | `rpc image show` draws the board's flash and each feature of its image; `plan`, `build` and `apply` make and put on another one ([below](#custom-images)). |
| `esp` | ESP32 boards, through esptool (`pip install esptool`; the standalone programs have it built in): `rpc esp info` names the chip, flash, PSRAM and MAC; `rpc esp backup` saves the whole flash to `~/.rpcortex/backups`; `rpc esp flash image.bin` writes an image, and `rpc esp flash` alone writes the latest release's. `rpc flash image.bin` does the same when the file is an ESP image, and either way a board with no backup on this computer is backed up first (`--no-backup` skips it) and an image for another ESP chip is refused. `rpc ports` lists ESP32 boards beside the Picos. |
| `web` | `rpc web` opens the browser tool on the RPCortex site. `--dir web` serves a local copy (this repository's web folder) on http://localhost:8765 instead (`--port` picks another port). `--build-source <checkout>` adds the build API the Image tab builds through, and `--build-listen <address>` opens it to the network with a token ([below](#building-from-the-image-tab)). |
| `watch` | `rpc watch "meminfo" --every 5` runs a command again and again until Ctrl+C. |

| `tui` | `rpc tui` is a full-screen program for the device. See below. |

A package can come in several builds: armv6m for every Pico, armv8m for the
Pico 2 and Pico 2 W (faster there), and WebAssembly for any board. When the
index lists them, `rpc install calc` downloads the one the board runs best, the
same one `pkg install` on the device would pick, and checks it against that
build's own SHA-256. A fat `.app` holds all of them in one file; `rpc install
calc.app` sends only the board's build, checked against the hash the file
carries for it, and says which one it was, so the board never stores builds it
cannot use and older firmware takes it too. A file with nothing for the board,
or a thin armv8m `.app` for a Pico or Pico W, is refused before anything is
sent. `rpc tui` and the browser tool do the same.

Transfers show a progress bar when stderr is a terminal. Every `put` and `get`
is checked end to end: the device compares the SHA-256 of what it wrote, and
`rpc` compares the SHA-256 of what it received.

Paths with spaces or non-ASCII characters work as they are; quote them for
your own shell. `rm` refuses a name containing `*`, which the device would
treat as a wildcard.

## Encrypted backups

```
rpc backup device.rpcbackup               files, settings and the list of packages, in one encrypted file
rpc restore device.rpcbackup -n           what putting it back would change
rpc restore device.rpcbackup              all of it, after a question
rpc restore device.rpcbackup --parts files --only /home/root/notes
```

A name that ends in `.rpcbackup` makes this kind; the Device tab has a button for it. The password has 8 letters or more
and is asked for (or taken from `RPC_BACKUP_PASSWORD`). It is kept nowhere: without it the file cannot be opened. The key
comes from PBKDF2-HMAC-SHA256 and the file is sealed with AES-256-GCM, so a wrong password and a changed or cut file are
refused before anything is sent.

**Never in it:** messages and their keys (the device does not encrypt them yet), accounts and passwords, saved Wi-Fi
networks, SSH keys, the computers a device trusts, the memory card and the firmware. Packages are listed by name and
version, and a restore says which are missing. There is no option to take the message keys to a new device: contacts are paired again there.

A restore needs a Pico 2 or a Phylax D2 with link protocol 5 (`restore=1`), and sudo; the other boards can be backed up, and
their firmware has no room for a restore. Everything is sent aside and checked by the
device first, then moved into place at its next start, so a cable pulled in the middle changes nothing. It can go to the
same device or another one; `--home` puts one account's folder into another's.

The older `rpc backup device.zip` and the copies `rpc image apply` makes are **not encrypted**. The first leaves
messages and their keys out too, and with `--with-system` it holds the device's secret keys. The second is the whole
flash, message keys included. Keep them as safe as the device.

## A computer the device trusts

On a Phylax D2 a computer may have the radios send only if it was paired on the device, is on the device's list, and
was allowed for the session on both. `rpc trust pair`, or *Trust this computer* on the Device tab, shows six digits;
the same six stand on the device, which asks. After that the Device tab can ask for 5 to 60 minutes. It ends with the
time, the cable, the device's lock or radio switch, or Back held on the device.

The device does all the checking, so Studio cannot skip any of it. **No firmware has a radio driver yet: nothing is sent.** The computer's half of the secret
is kept in `trusted.json` beside the remembered boards, readable by its user only (the browser tool: in the browser's storage); whoever has a copy counts as this computer.

`rpc unlock` opens the device's lock from such a computer, if *Unlock from a computer* was switched on there (it is off
at first). It asks for the account's password, then for the device's code, at a terminal only; neither is kept. Five wrong tries,
counted together with keyboards, and only the device's own buttons unlock it. The device shows which computer did it. It does not
work in the session in which the computer was paired, nor over Bluetooth.

## Custom images

A board's firmware is built with or without each feature (Wi-Fi, Bluetooth, SSH, microSD, the
add-on drivers and the rest; the RPCortex repository's `tools/features.py` has the list), and the
board says which it has: `features` on the board, or `rpc image show` here.

```
rpc image show                       the flash and every feature, largest first
rpc image show --watch               the same, looked at again every 3 s until Ctrl+C
rpc image plan --without bluetooth --with drivers
rpc image build --source ../RPCortex --without bluetooth --with drivers
rpc image apply ../RPCortex/out/rpcortex-v2-pico2_w-nobt-drv.uf2
```

`show` draws the firmware against its slot and the filesystem's use as two bars, then each
feature, in or out of this image, with the flash and RAM it costs on this board, largest first,
and the features that are packages (modules, which `sudo features add` installs with no new
image). The figures are the board's own table, measured by the OS's tools at the build the
output names, each against the board's standard image, and each including what needs it:
Wi-Fi's figure holds Bluetooth's and SSH's. Firmware from before the board printed its
firmware's size shows the features without the bar. `--json` prints what the board said.

`plan` takes changes to the image on the board. Asking for a feature brings what it needs, and
leaving one out takes what needs it, each named. Since every figure is against the standard
image, it estimates both images from there (a figure that holds another counted once) and takes
the difference, so a change to a board already on another image counts only what changes. It
compares the result with the slot, the slot changing too when the big slot
(`bigslot`, Pico W) comes or goes. The answer is an estimate from the measured table, not a
build, and says so; an image over the slot, an unknown name, a feature the board cannot have
and a requirement left out are errors (status 1). It ends with the `build` line for that image.

`build` runs `tools/release.py image` in a checkout of the RPCortex repository (`--source`, or
`$RPCORTEX_SOURCE`), which needs the ARM toolchain and the pico-sdk, shows its output as it
comes and names the image it made. With `$RPCORTEX_SOURCE` set, `--source` can be left out of
the line `plan` and the Image tab print, where it reads `path/to/RPCortex`. Its `--with` and `--without` are changes to the board's
standard image, as `build.sh` takes them (`plan` prints them in that form). `--board` defaults
to the board plugged in.

`apply` writes nothing until two copies exist, both read back:

1. the board's files, its packages and its system settings (the registry with the saved Wi-Fi
   networks, the accounts, the device key and the SSH host key, read with sudo) in a zip, which
   is opened again and every file checked against the SHA-256 in its manifest;
2. its whole flash, firmware and filesystem together: the board is reset into BOOTSEL and
   `picotool save --all` reads it into a `.bin`, selected by the board's USB serial number and
   refused if it is under 2 MB or not whole 4 KB sectors, with its SHA-256 written beside it (`<file>.bin.sha256`). An ESP32-S3 is read with esptool's
   `read-flash` instead.

Both go to `~/.rpcortex/backups` (`--backup-dir` elsewhere), named by the board's serial number
and the time in UTC. If either copy fails, nothing is written and a board already in BOOTSEL is
restarted into the firmware it had; `--force` goes on regardless, and also writes an image whose
board or chip does not match. A switch `sudo features add|remove` left waiting for a restart is
forgotten first (`sudo features cancel`), since it would otherwise replace the new image at the
next restart. Then the image is written (picotool, still in BOOTSEL; or esptool), the board's
console is awaited, the build's system packages are seen to as after `rpc flash`, and the
features before and after are compared. A package the backup holds that is no longer installed
is installed again from the backup (`--no-restore-packages` leaves it). Last, it prints the
copies and the command that puts each back:

```
rpc restore <backup>.zip                                  files, packages and settings
picotool load <backup>.bin --ser <serial>, then picotool reboot --ser <serial>
                                                          the whole flash, from BOOTSEL
rpc esp flash <backup>.bin --offset 0                     the whole flash of an ESP32-S3
```

`--no-flash-dump` skips the second copy (for a computer without picotool) and writes through
the BOOTSEL drive as `rpc flash` does. The order (both copies before any write, a failed copy
stopping it) is tested with picotool, esptool and the BOOTSEL reset replaced by recorders;
none of it has yet run against a board.

The Image tab of the desktop app and the browser tool draws the same view, read again every
4 seconds while the tab is open. Each feature has a switch; the plan for the switches set is
shown beside the current image, with a **Build** button where building is switched on
(below) and the `rpc image build` line to copy in any case. **Back up** saves the files, packages and settings as
a zip in the same layout, which `rpc restore` takes, after reading it back. **Write an image**
takes a `.uf2` only after such a backup of this board in this session, checks the image's chip
and board against the board, and writes it through BOOTSEL as the Firmware tab does; afterwards
it compares the features and offers to install again, from the backup, any package that went.
A page cannot read a board's whole flash, so the tab points at `rpc image apply` for that copy.
A browser does not report where a download went, so after a backup there it says to check the
downloads folder. An ESP32-S3 is written with `rpc image apply` only.

### Building from the Image tab

A build always runs on a computer with the ARM toolchain, the pico-sdk and a checkout of the
RPCortex repository. The page sends a board and two lists of feature names and nothing else; the
folder and the command belong to the side that builds, which checks every name against that
checkout's own `tools/features.py` for that board and runs `tools/release.py image <board>
--with ... --without ...` from an argument list (never through a shell), one build at a time.

- **The desktop app** builds by itself. The checkout is chosen in Settings, *Building images*,
  through the system's folder picker, and must hold `tools/release.py` and `tools/features.py`;
  it is kept in the settings file as `build_source`, which the page cannot set.
- **A browser** builds through `rpc web --build-source <checkout>`, which adds a build API to the
  local server on http://localhost:8765. Settings, *Building images*, names that server for a
  page from elsewhere (the copy on the RPCortex site); a page the server itself serves (`--dir
  web`) finds it without that.
- **A phone** (or any other computer) uses `rpc web --dir web --build-source <checkout>
  --build-listen 0.0.0.0` and opens `http://<that computer's address>:8765/`. Listening on
  anything but localhost, the server prints a token at start; the page sends it with every
  request (Settings, *Token*, kept in that browser only), and without it nothing is built or
  served.

The API, for other tools:

```
GET  /api/build                  the boards and each one's features, and the build running
POST /api/build                  {"board": "pico2", "with": [], "without": ["sd"]}  ->  {"id": ...}
                                 400 for a board or name not in the table, 409 while one runs
GET  /api/build/<id>?from=N      state (running, done, failed), the log from line N, the image
GET  /api/build/<id>/image       the .uf2 (or an ESP32-S3's .bin)
```

On localhost a request is refused unless its `Host` is localhost and its `Origin`, when it has
one, is the server itself, localhost, the desktop app or the RPCortex site; a build must be sent
as `application/json`, so a form on another site cannot start one. Off localhost the token
(`X-RPC-Token`) is needed as well. The image comes from the checkout's `out/` folder and nowhere
else.

While a build runs, the tab shows its log in a panel that opens, the time it has taken, and a
bar when the compiler prints its `[n/m]` steps. Then **Write to the board** puts the image on
the board connected, behind the same backed-up-this-session rule as a chosen file, and **Save**
keeps the file. With no board connected (a phone), a board is chosen from the build side's list
and its standard image is the starting point: the same switches, with no sizes to estimate.

## The TUI

`rpc tui` (or `python -m rpctool.tui`, or `rpc-tui`) puts the whole device on one
screen. It is not a wrapper that types commands into a terminal. It talks to the
device over the link protocol through the same library as `rpc`, from one
background thread that owns the port, so the screen never waits on the device.
It takes `--port` and `--user` like `rpc` does, and `--version` prints its version.

It looks like Orbit: the device and its state along the top, the screens in a
"nav" box on the left, each with a status square, the screen itself on the
right, and a "status" box at the bottom with the latest message and the keys
for the screen in view.

| Screen | What it shows | Keys |
|---|---|---|
| 1 device | the version, board, build, features, account and port; memory, storage, uptime and Wi-Fi, read again every 5 seconds (Wi-Fi every 30) | `r` read again, `w` Wi-Fi now, `b` reboot, `f` flash a `.uf2` from this computer, `B` back up, `R` restore |
| 2 files | the device on the left, this computer's current folder on the right | `←` `→` pick a side, `Enter` open a folder or view a file, `Backspace` the folder above, `c` copy to the other side, `v` view, `m` new folder, `n` rename, `d` delete, `r` list again |
| 3 packages | what is installed beside what the package repository offers for this board, with `update` where the versions differ | `i` install, `u` upgrade, `U` upgrade everything, `d` remove, `a` install a `.app` from this computer, `r` read again |
| 4 firmware | the running version against the latest release | `u` update with `sudo update online`, `f` download the `.uf2` for this board and flash it through BOOTSEL, `r` check again |
| 5 logs + tasks | `ps` and the log, read every 3 seconds, and any lines the device prints by itself | `↑` `↓` pick a task, `x` stop it, `PgUp` `PgDn` scroll the log |
| 6 terminal | the device's own console | `Enter` opens it, every key then goes to the device, `Ctrl+]` comes back |

Everywhere: `1` to `6` or `Tab` switch screens, `Esc` cancels what is running
(a copy, a download, an update), `t` changes the theme, `?` shows every key, and
`q` quits. Copies are checked with SHA-256 both ways, and anything that deletes or
replaces asks first.

**sudo.** When the device says a request needs sudo, a masked prompt asks for the
signed-in account's password, sends it with `AUTH`, and repeats the request.
`$RPC_PASSWORD` is tried first when it is set. The password is never shown,
written down or logged.

**Terminal.** Opening it leaves link mode with `BYE` and keeps the port open, so
the prompt is right there. `Ctrl+]` goes back into link mode the way `rpc` always
does (a Ctrl+C, then `link`), so anything still running at the prompt is
interrupted.

**Unplugging.** With the cable pulled, the top bar says disconnected. Plugged back
in, the board is found again on its own, as it is after a reboot, an update or a
flash.

**Firmware and the version change.** Since 2026-11-21 versions read
`v2.0.<build>`. A device on v2.01-beta to v2.05-beta compares those numbers as
older than its own, so the Firmware screen says so, and its one update uses
`--force`. After that, updates are offered as usual.

**Install.** The top of the Firmware tab says what is plugged in and offers what fits. A board
running an older build is offered the update (over the air, or sent from the computer). A Pico in
BOOTSEL is found by its drive (the desktop app scans the mounted drives for `INFO_UF2.TXT`, which
names the chip), and the `.uf2` is saved or written to the drive once the board is chosen
(Pico 2 W or Pico 2 for an RP2350, Pico W or Pico for an RP2040). An ESP32-S3 with no RPCortex is
told apart by its USB ids (Espressif's own, or the USB serial adapters ESP32 boards use) and is
written with esptool, which the page does not speak: it offers the release's `.factory.bin` to
save and the `rpc flash latest` command, which finds the board, backs it up and writes it. A Pico
running something else is told to hold BOOTSEL while plugging it in. A browser sees only the
ports it was given permission for and cannot see a drive, so there the screen offers the same
saves and the existing drive picker; the desktop app sees both. The port chooser lists
Raspberry Pi boards and the ESP32 ones; *List every serial port* still shows the rest. The ids are
the command line tool's (`tests/test_usb_ids.py` keeps them equal). Whether the drive scan finds a
real BOOTSEL drive on each system, and the write onto one, are DEVICE-UNCONFIRMED: no board in
BOOTSEL was attached, and the tests use folders built the way desktops mount the drive.

**Backup.** `B` on the Device screen backs up to a folder or a `.zip`, with
switches for the packages and the system files, and says what it left out. `R`
restores; with system files in the backup it names each one and asks whether to
put back everything or only the files.

**Themes.** `t` cycles tui (the graphite default), phosphor, amber, ember, frost,
lilac, mono, ocean and paper, and the choice is remembered in `config.json` in
`~/.config/rpc-tui` (or `$XDG_CONFIG_HOME`) on Linux, `~/Library/Application
Support/rpc-tui` on macOS and `%APPDATA%\rpc-tui` on Windows. Colours are the
exact ones on a terminal with 24-bit colour, the nearest of 256 on most others,
and the basic eight where that is all there is. Without colour it still reads
well, in bold, dim and reverse. `--colours 256|8|mono` sets the depth by hand,
and `--ascii` draws the boxes with plain characters. It needs at least 80 by 24 and
follows the window when it is resized.

**Windows.** Python on Windows has no curses. `rpc tui` says so and gives the one
command that adds it: `pip install windows-curses`. It works in Windows Terminal
and the classic console.

## Older firmware

Firmware from before link mode answers `'link' is not a command`. `rpc` then
works through the prompt and says so: `exec` types the command (with a marker
after it to find the end of its output, and its exit status from the shell's
own `&&` and `||`), and `put` and `install` use the old `put` command. `get`,
`ls`, `stat`, `cat` of binary files and `backup` need link mode; `rpc flash`
updates the firmware.

## Notes per system

**Linux.** The port is `/dev/ttyACM0` or similar, owned by the `dialout` group
(`uucp` on Arch). Add yourself and log in again:
`sudo usermod -aG dialout $USER`. On distributions that run ModemManager, it
can probe a newly plugged-in serial port for a few seconds; if the first command
after plugging in gets a garbled answer, wait a moment and run it again. `rpc
flash` needs the BOOTSEL drive mounted, which desktop environments do on their
own; without a desktop, mount it by hand or install `picotool`, which `rpc
flash` uses when no drive appears.

**macOS.** The port is `/dev/cu.usbmodem…` (use the `cu.` one, not `tty.`). No
driver is needed. The BOOTSEL drive mounts under `/Volumes`. If HTTPS
downloads fail with a certificate error, run the "Install Certificates" command
that comes with python.org's Python.

**Windows.** The port is `COM3`, `COM4` and so on; Device Manager lists it under
"Ports (COM & LPT)" as a USB Serial Device. Windows 10 and 11 need no driver.
Only one program can have a COM port open, so close other terminals first.
`rpc term` works in Windows Terminal and the classic console. The BOOTSEL drive
appears as a new drive letter.

## As a library

```python
from rpctool import Device

with Device.open() as dev:              # or Device.open("/dev/ttyACM0", user="root", password="...")
    print(dev.hello["os"], dev.hello["board"])
    r = dev.exec("ls /home")
    print(r.rc, r.text)
    dev.put(b"hello\n", "/home/root/hi.txt")
    print(dev.get("/home/root/hi.txt"))
    for entry in dev.ls("/home/root"):
        print(entry.type, entry.size, entry.name)
```

Every error is an `rpctool.RpcError`; a refusal from the device is a
`LinkError` with the protocol's error `code` (`nofile`, `perm`, `digest`, …).
`Device(..., sudo_password=...)` takes the account's password (or a function that
asks for it) for sudo; `dev.sudo_line("pkg install x")` puts `sudo` in front where
the firmware has it, and `exec` and `put` send `AUTH` and try again when the
device asks for sudo.
`Device` takes a `Transport`, which wraps anything shaped like pyserial's
`Serial` (`read`, `write`, `in_waiting`, `close`), so a script can hand it
something other than a real port.

## Tests

```
python3 -m unittest discover -s tests
```

No hardware and no serial port: `tests/mockdev.py` is a pretend device written
from the firmware's source (the prompt and its line editor, the login prompt,
link mode as the firmware's `os/shell/link.cpp` implements it, the old `put`, firmware without
link mode), with CRLF line endings and background lines dropped between frames.
The tests run every command against it, the fallback for old firmware, logging
in, recovering a device an earlier client left in link mode or mid-transfer,
cancelling with Ctrl+C, digest errors in both directions, timeouts on both
sides, and paths with spaces and Unicode. With pyserial installed, one test
also runs the real serial library against the mock on a pseudo-terminal.
`tests/test_tui.py` drives the TUI key by key against the mock, drawing on a grid
of text in place of curses: every screen's actions, the sudo prompt, unplugging
and plugging back in, cancelling, the terminal and backups with system files.
`test_bridge.py` gives the mock no network (`netless=True`): it asks for URLs in
the middle of an `exec` and at its prompt under `rpc term`, and `rpc` answers
from an HTTP server on 127.0.0.1 (redirects, a 404, gzip, a slow server, the
allowlist on every hop, the size cap, a cancel from either side).
`tests/test_web_js.py` runs the browser tool's own tests (`web/test/*.test.js`:
the link client, version comparison, updates, packages and the network bridge)
under Deno or Node, and is skipped with neither.
A few tests check the tool against the firmware's own files (its default
package index and the index fixtures). They read a checkout of the RPCortex
repository named by `RPCORTEX_DIR`, and are skipped without one; CI always
runs them.

## Contributing

Bug reports and ideas go in [the issues](https://github.com/dash1101/rpcortex-studio/issues/new/choose),
questions on [Discord](https://discord.gg/hcEWwSNDBa), and security problems by email
([SECURITY.md](SECURITY.md)). [CONTRIBUTING.md](CONTRIBUTING.md) covers pull requests.

## License

The RPCortex License: the source is public to read and learn from; anything else
needs written permission. See [LICENSE](LICENSE).
