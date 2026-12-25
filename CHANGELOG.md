# Changelog

## Unreleased

### New

- **Five looks.** Settings now opens with them: *RPC*, like rpc.phylaxlabs.app and the new default; *Phylax*, the same in red; *D1*, the Phylax D1's one-color screen with its own letters and icons; *D2*, the Phylax D2's cards and tiles in any of its seven colors; and *TUI*, the look Studio had until now, with all its themes and the theme editor. RPC, Phylax and D2 have dark and light, and follow the system unless told otherwise. A theme you had picked is kept, in TUI. If you had it on *Follow the system*, Studio cannot tell that from never having picked, so it opens in RPC: choose TUI once to have it back. A look chosen here wins over a theme sent by Orbit. In the browser tool and the desktop app; the terminal program and the Android app look as they did.
- **Encrypted backups of the whole device.** *Back up this device* on the Device tab, or `rpc backup <name>.rpcbackup`: files, settings and the list of packages in one file behind a password. Putting it back shows first what would change, takes all of it or parts, and the device applies it whole or not at all (a Pico 2 or a Phylax D2, firmware with link protocol 5; the other boards can only be backed up). Messages and their keys, passwords, saved Wi-Fi and SSH keys are never in it.
- **Trusted computers, for the Phylax D2.** `rpc trust pair` or *Trust this computer* pairs this computer on the device; the Device tab can then ask to use the radios for a while, which the device's owner allows with a press. There is no radio driver yet, so nothing is sent.
- **`rpc unlock`, for the Phylax D2.** Opens the device's lock from a computer it already trusts, when that is switched on there: the account's password first, then the code, typed at a terminal and kept nowhere. No device has run it yet.
- **The board's clock is put right on connect.** Firmware from 2026-12-15 says its clock in HELLO (`time=`); when it is more than a minute from the computer's, `rpc`, the desktop app and the browser tool set it (UTC, with `date set`) before anything else. A board without Wi-Fi has no other way to learn the time. Firmware that does not say is left alone, and an account that may not set the clock just keeps the old time.
- **The `phylax_d2` board is known.** Studio picks the ARMv8-M builds of packages for it, shows it as Phylax D2, checks that an image is for its chip, and its image planner has the board's three features of its own (`phylaxui`, `maps`, `messages`). The other boards never list those. No release has an image for this board, and none of this has run on one.
- **Bluetooth input (`btinput`) in the image planner**: game controllers and keyboards, standard on the Pico 2 W only. The add-on drivers are no longer offered for the Phylax D2, whose pins are not theirs.
- **Custom images: `rpc image` and an Image tab.** `rpc image show` draws the board's flash (the firmware against its slot, the filesystem) and each feature of its image, in or out, with the flash and RAM it costs there, largest first; `--watch` keeps it current. `rpc image plan --with a --without b` estimates an image with those changes from the board's measured table: what comes and goes with each change, each figure counted once, and the result against the slot (it says it is an estimate). `rpc image build --source <RPCortex checkout>` runs the OS's `tools/release.py image` and names the image it made. `rpc image apply <file.uf2>` writes nothing until the board's files, packages and settings are in a zip that has been read back and checked, and its whole flash is in a `.bin` (`picotool save --all` in BOOTSEL, or esptool on an ESP32-S3) with its SHA-256 beside it; a failed copy stops it unless `--force`. It then writes the image, compares the features before and after, installs again any package that went, and prints the command that puts each copy back. The desktop app and the browser tool have the same view in a new Image tab (keys 1 to 9 now), with a switch per feature, the estimate, the build command to copy, a backup that `rpc restore` takes, and a write that waits for that backup. A page cannot copy the whole flash; the tab says to use `rpc image apply` for that. Not yet run against a board.
- **Building from the Image tab.** A Build button builds the image the switches describe and follows the build's log, then offers to write it to the board (after the same backup) or save it. The desktop app builds from a checkout chosen in its own folder picker (Settings, *Building images*). A browser builds through `rpc web --build-source <checkout>`, which adds a small build API to the local server; `--build-listen 0.0.0.0` lets a phone on the network build too, with a token the server prints at start. Either way the page sends only a board and feature names, each checked against the checkout's `tools/features.py`, the build runs from an argument list and never a shell, and one runs at a time. With no board connected, a board is chosen and its standard image is the starting point.
- **`rpc flash latest`**: the board's image from the latest RPCortex release, checked against the release's SHA-256 before anything is written. For an ESP32-S3 that is the whole-flash `.factory.bin`, written at offset 0 with esptool after the board is backed up (its files are kept); for a Pico, the `.uf2` through BOOTSEL as before. The board is worked out from what is plugged in (an ESP32 by its USB port, nothing typed at it), or named with `--board`; `--releases` reads the release from another URL or a folder. `rpc esp flash` with no file does the same for an ESP32.
- The standalone RPC Studio programs have esptool built in, so writing an ESP32 board needs nothing else installed.
- **Fix access on Linux.** When the desktop app is refused a serial port for lack of permission, it offers to install a udev rule (`/etc/udev/rules.d/60-rpcortex.rules`, `TAG+="uaccess"` for the Raspberry Pi, Espressif and WCH vendor ids) through `pkexec`, so the logged in account can open the boards at once without joining the dialout group or logging out.
- **One window.** Starting the desktop app while it is open brings the open window forward (restored if it was minimized) instead of opening a second one, and a `--theme` it is given the second time is applied to the open one.
- **Packages: what is on the board, and an Install picker.** The Packages tab shows what is installed, each with Update and Remove. *Install...* opens a picker over the repository (searchable) or a file. Before anything is downloaded, each package says whether this board can run it, and what it lacks if not: the wrong processor, a newer RPCortex (`minos`), a feature the image was built without (`needs`). A newer version of an installed package that the board cannot take yet is shown as waiting, and a package that another one replaces is named. The rules are the firmware's `pkgcompat.cpp`, ported with its test cases.
- **Add by address.** The Connect tab of the desktop app takes a board's IP address or name and a port (22 unless changed), for a board a scan does not reach: on another network, or on a tailnet (a `100.x` address or a MagicDNS name). The address is checked before anything is sent, looked at the way a scan looks at each address (with a few seconds to answer rather than under one), and handed to the same pairing, with the host key's fingerprint to check. A failure says which it was: nothing answered, the port refused, a server that is not an RPCortex board, or a board that showed no key. The board is remembered like a scanned one.
- **Files works like a file manager.** Double-click (or Enter) opens a folder, or a text file in an editor under the list; a file that is not text, or is over 256 KB, is offered for download instead. A path bar takes a typed path (relative paths and `..` work; Ctrl+L focuses it). Right-click, or Shift+F10 on a row, gives open, edit, download, rename, delete, new file and new folder. Files dropped on the list upload into the folder shown, and dropped on a folder's row, into that folder. Everything goes through the link's own file calls.
- Replacing anything asks first: an upload onto a name that is already on the board (each one in turn), a rename onto a file, and a save over a file that changed on the board since it was opened. A rename onto a folder is refused, since the board's `mv` would move the file inside it. Deleting still asks.
- **Themes in one dropdown, and your own.** Settings has one dropdown for the theme (follow the system, the nine built-in themes, custom ones) in place of the grid of cards, with a preview. *Duplicate and edit* copies the chosen theme and opens its fourteen colour roles for editing, with the page showing each change live and a note when the text is hard to read; *Edit* and *Delete* work on a custom theme. A custom theme is kept in the settings file Orbit and the terminal program share, beside the built-in theme it was copied from, which `theme` keeps naming so a program that does not know custom themes still draws a built-in. The `t` key cycles the custom ones too.
- **One place for icons and motion.** The icons (the rail and the Home tiles) are in `web/js/icons.js` and every duration, delay step and curve is a named token in `web/css/tokens.css`, so another app can take the same set and the same timings from there. The page looks and moves as before, with the few odd timings rounded to the token nearest them. A test keeps icon paths and durations from being written anywhere else.
- **Install: one screen for a board with no RPCortex and one on an older build.** The top of the Firmware tab says what is plugged in and offers what fits. A board on an older build is offered the update, over the air or sent from the computer. A Pico in BOOTSEL is found by its drive (the desktop app reads `INFO_UF2.TXT` on the mounted drives for the chip), and the image is saved or written to it once the board is chosen. An ESP32-S3 is recognised by its USB ids and offered the `.factory.bin` and the `rpc flash latest` command, since the page does not speak esptool. The port chooser now lists ESP32 boards too, and names them. The desktop app may write a `.uf2` only to a drive it found itself. The ESP32-S3 was already in the board list and the Firmware tab.
- **Android: packages like the desktop app.** The Packages tab lists what is installed with Update and Remove, and *Install...* opens the repository (searchable) or a package file. A package the board cannot run is greyed out with the reason (the wrong processor, a newer RPCortex, a feature the image was built without), before anything is downloaded; the rules are the firmware's `pkgcompat.cpp`, ported with its test cases. The phone downloads the package, checks it against the repository's SHA-256 and sends it to the board, so a board with no Wi-Fi installs and updates too. A fat package file sends only the build the board runs best. The ESP32-S3 is told apart from the Picos.
- **Android: add a board by address.** The start screen takes a host name or IP address and a port, for a board the phone cannot find by itself: on another network, or on a tailnet (a `100.x` address or a MagicDNS name). The phone first reads the board's SSH host key and nothing else, and shows its fingerprint to check against `ssh server fingerprint` on the board; only then does it ask for the account and its password, which go only to a board that shows that key, are used for that one sign in and are not kept. It then gives the board its own key (as pairing over the cable does, but at the address it was reached at, so a tailnet address is kept as it is) and connects with the key from then on. A server that is not an RPCortex board, a closed port, and a wrong password each say so.
- **Android: the board's settings.** A new System tab shows and changes what the board's own `settings` panel offers, and its network, using the board's commands over the link (never the registry file): Wi-Fi (state, networks in range, join or forget a saved network, disconnect), the address (DHCP, or static with the netmask, gateway and DNS, checked on the phone first), the SSH server (on or off, port; switching it off over SSH says it ends the connection first) and the update channel (stable or rolling). The panel's other rows are listed with the board's own defaults and changed with the same rules as the panel. A Wi-Fi network the board has no saved password for cannot be added from the phone yet: the board asks for the password at its own prompt, which a link request cannot answer.
- **Android: a terminal.** A new Terminal tab opens a shell on the board with a full xterm screen: colours (16, 256 and true colour), scrollback (drag to read it), the alternate screen that full-screen programs such as htop, tmux, vim and less use, cursor addressing, tabs, mouse reports and bracketed paste, with a key bar for Esc, Tab, Ctrl, Alt, the arrows, Home, End, Page Up and Down, and paste, and a hardware keyboard's keys. Over Wi-Fi it is a second SSH connection with a pty beside the link (the board serves two sessions at a time) and tells the board when the window changes size. Over USB it is the board's console, so link mode is left while the terminal is open and entered again when it is closed. The emulator is checked against the firmware's own virtual terminal cases and against recordings of real programs compared with the pyte emulator.
- **Android: write a firmware image to a board in BOOTSEL.** A board plugged in with its BOOTSEL button held (or with no RPCortex on it) is listed on the start screen, and a .uf2 from the phone is written to it over the board's own USB boot interface (PICOBOOT), sector by sector with a read back, then the board restarts into it. The image's chip is checked before anything is erased, and files on the board are kept. The ESP32-S3 download protocol is in the app's library and tested, but is not offered on a screen yet: it needs the phone to toggle the board's reset lines, which the USB serial layer does not do.
- **The desktop app tells Dot about devices.** Dot is a cat that lives on the desktop, a program of his own. When a device connects over the cable or Wi-Fi, or goes, the app says so to him, and he can light up and hop onto its window. He hears the kind of device, there or gone, and where the window is; nothing else, and only on the same computer and account. *Tell Dot about my devices* in Settings switches it off. Without Dot nothing changes.

### Improved

- The desktop app lists serial ports off the window's own thread. It asked every second and a half, and a slow listing (many ports, or Windows) held up drawing each time.
- `RPC_STUDIO_TIMING=1` makes the desktop app print, on its standard error, where its start-up time goes.
- An ESP32-S3 on its own USB port (Espressif's USB serial) is used by `rpc exec` and the rest without `--port` when it is the only board plugged in. A USB serial adapter, which could be anything, is still only used when named.
- The Firmware page of `rpc tui` and the browser tool's Firmware tab know the ESP32-S3: no BOOTSEL drive is offered for it; they say to use `rpc flash latest`, and the browser tool saves the release's `.factory.bin`, checked, for esptool. Over-the-air updates are offered as for any board. A whole-flash image chosen as an update is refused with what to do instead.
- NovaLabs is now Phylax. The hosted copy of Studio, the links and the contact address are at rpc.phylaxlabs.app and support@phylaxlabs.app; the build API (`rpc web --build-source`) accepts pages from rpc.phylaxlabs.app as well as the old address.
- The Android app says "By Phylax". Boards whose USB maker name is "Phylax" (firmware from the rename on) are recognised as RPCortex boards, as those saying "Nova Labs" still are.

### Fixed

- The plain `.zip` backups (`rpc backup`, and the Image tab before it writes an image) no longer hold messages and their unencrypted keys.
- The browser and desktop pages recognise a Pico 2 or Pico 2 W `.uf2` again. Since the A/B firmware those files are absolute from end to end and start with a partition table, so the page could not tell which chip they were for (`rpc flash` already could).
- Listing serial ports no longer fails while another board is half way through leaving the bus. With a Pico and a Pico 2 going through BOOTSEL beside it, an ESP32-S3's `rpc flash` stopped with a TypeError from pyserial; after the retries, the list is now read one port at a time and a port that is coming or going is left out.
- **A slow DNS lookup no longer ends a bridged fetch.** Before fetching for a board, `rpc` looks the server's name up, to refuse the computer itself and (for `rpc bridge`) its network. That lookup ran on the thread that tells the board the computer is still working, so a resolver slower than the board's 10 seconds read as the computer having gone away: "the computer did not answer for 10 s", seen on a Pico 2 fetching `latest.json`. The check now runs with the fetch, and the board hears from the computer every two seconds throughout.
- **The desktop app no longer blames another program when it is not allowed to open a serial port.** On Linux, an account outside the dialout group was told "Another program has this port open", which sent people looking in the wrong place. A refusal for lack of permission now has its own message, which names the group. A port that really is held by another program says what it always did.
- After `rpc flash` on a board with Wi-Fi, installing the system packages no longer reports a failure when the board is already fetching them itself at boot. Studio waits for the board's own fetch (up to three minutes) and installs only what is still missing.
- After writing, backing up or identifying an ESP32-S3, the board starts its firmware again. esptool's usual reset left one on its own USB port waiting in the boot ROM's download mode until it was reset by hand; it now ends with a watchdog reset on that chip.

## v1.8.0, 2026-12-07

### New

- **Packages built for each kind of Pico.** A package can now come in a build for every Pico (armv6m), a faster one for the Pico 2 and Pico 2 W (armv8m), and one in WebAssembly for any board. `rpc install <name>`, the Packages page of `rpc tui` and the browser tool's Packages tab download the one build the board runs best, the same one the device's own `pkg install` would pick, and check it against that build's own checksum in the index. An index that lists one build per package works exactly as before.
- **Fat package files.** `rpc install x.app`, `a` on the Packages page of `rpc tui` and *Install a file* in the browser tool take a `.app` that holds several builds of one package. Only the build for the connected board is sent, after checking it against the checksum the file carries for it, and one line says which build that was. So it works on firmware from before fat packages, and nothing the board cannot use lands on its storage (which matters on a Pico W). A file with no build for the board is refused, naming the board's processor and the builds the file has.

### Improved

- A package file built only for the Pico 2 (armv8m) is refused before anything is sent when the board is a Pico or Pico W, instead of being sent and turned away by the board.
- `rpc install --list --board` marks what has no build for that board, counting every build the index lists.
- `rpc flash` installs the system packages of the build it just flashed (`top`, `fetch`, `settings`: commands of RPCortex v2 that live in packages rather than the firmware), through this computer, when the board says some are missing. A board with Wi-Fi fetches them itself; this covers one without. `--no-system` leaves them alone; firmware from before them is left alone.

## v1.7.1, 2026-12-06

### Fixed

- A command line that says `sudo` (`rpc exec`, the terminal app, the browser tool) now sends the password before the line instead of after the device refuses it. The device used to run everything before the `sudo` and, on firmware before 2.0.884, everything after it too, and then the whole line again once the password was in: `sudo pkg install x; rm x` deleted x before the install could use it. An account that cannot use sudo still gets the device's own explanation.

## v1.7.0, 2026-12-06

### New

- `rpc devices` (or `rpc list`) lists every board this computer can reach in one numbered table: the RPCortex consoles and possible ESP32 boards on USB, the boards on the network whose SSH server greets as RPCortex (a two-second look at port 22 across this computer's own networks), and the boards it remembers. Nothing is typed at a board to list it. `--no-scan`, `--subnet`, `--timeout` and `--json`.
- `rpc connect` opens one, by its number, a name, an address or a port: the console for a board on USB (following a Pico through a restart, and an ESP32 without resetting it), an SSH login for one on the network, asking which account with the last one as the default. The choice is remembered, so next time Enter opens it again.
- Plain `rpc` in a terminal lists the boards and asks which to open. In a script or a pipe it still prints the help, and `rpcortex-studio` with nothing after it still opens the full-screen app.
- **RPC Studio finds boards on the network.** In the desktop app, *Find boards on this network* on the Connect tab lists every board whose SSH server is on, with its host key's fingerprint, in a second or two. Pair one right there with no cable: check the fingerprint against `ssh server fingerprint` on the board, type the account and its password once, and from then on it connects with this computer's key. In the browser tool the Connect tab says plainly that this needs the desktop app.
- **Settings in RPC Studio**, on a tile of their own at the bottom of the rail: the theme (with a preview of each), the account to log in as (or *guest*, with no question at all), reconnecting to the last board when it opens, and animations. The desktop app keeps them in the file the terminal program uses, so Orbit's settings for RPCortex Studio now change the app too, even while it is open. The page says where everything is kept.

### Improved

- **RPC Studio looks and feels like Orbit**: monospace throughout, boxes titled in their borders, a rail of tiles with a light for whether each part is ready, a status line with key hints along the bottom (`j`/`k`, `1`–`8`, `t`, `,`, `?`), and Orbit's buttons, switches and theme cards. The top bar and the rail stay put while a page scrolls, on a phone too. Panes rise into place, gauges fill to their values, the connection light pulses in link mode, toasts slide in and out, and an update's steps sweep and tick off as Orbit's installer does. All of it stops for the system's reduce-motion setting, or with Animations off.
- The login window offers the account from Settings and goes straight to its password.
- Reconnecting picks the same port when two boards of a kind are plugged in, and asks rather than guessing when it cannot tell them apart.

### Fixed

- Reloading RPC Studio's page (or its window reopening it) closes the serial ports and Wi-Fi sessions the page had open, so the board is free for the page again instead of turning it away.
- RPC Studio's window has its icon on Linux, in the title bar and the taskbar: it now sets the R mark on the window itself, and takes its app id as its Wayland app id and X11 class, so the desktop matches it to its apps-menu entry. (Orbit 0.8.7 writes that entry to match; the `.deb`'s entry does too.)

## v1.6.2, 2026-12-06

### Improved

- `rpc install` and the Packages tab offer WebAssembly apps (`"arch": "wasm"` in the index) on every board, as `pkg` on firmware 2.0.814 and later does.

## v1.6.1, 2026-12-05

### Fixed

- The release now has the macOS desktop app as a plain `.app` in a tar (`rpcortex-studio-desktop-macos-arm64.tar.gz`), which Orbit installs on a Mac; 1.6.0 had only the `.dmg`.
- `rpc exec reboot` (and any command that restarts the board) on a board behind a USB-serial chip, like an ESP32-S3's CH343, waited out the whole minute and then typed into the board's login prompt: such a chip keeps its port open through the restart. The chip's boot message now counts as the board restarting, and the command ends at once.

## v1.6.0, 2026-12-05

### New

- **RPC Studio for the desktop**: the browser tool in a window of its own, on Windows, macOS and Linux, using the computer's serial ports directly (no Chrome needed). Installers for each system come with every release, and portable copies that Orbit installs.
- **Bluetooth, in the browser tool**: pair a Pico W or Pico 2 W once over the cable, then connect to it without one (Chrome and Edge, which have Web Bluetooth). The link is encrypted end to end, and only a paired browser can open it.
- `rpc gateway`: a board plugged into a computer, offered as an SSH login on that computer, for a board with no network of its own.
- **Home**, in the browser tool and the desktop app: the board at a glance and a launcher. The board, its firmware, uptime and network, gauges for memory and storage, then large tiles for everything Studio does, then a tile for every app on the board that opens it in the Terminal. It is where Studio starts and where it goes once a board connects; the tabs are all still there.
- `rpc ssh`: an SSH login that logs back in by itself when the board restarts.
- `rpc esp info | backup | flash`, and `rpc flash` and `rpc ports` know ESP32 boards (through esptool), backing a board up before anything is written to it.
- **Wi-Fi, in the desktop app**, the way the phone app does it. Pair a Pico W or Pico 2 W once over the cable (Device tab, **Pair this computer for Wi-Fi**), and from then on it connects over the network from the Connect tab, cable or not. The board takes this computer's SSH key for the signed-in account, and the app keeps the board's address and its SSH host key: anything else at that address is turned away before a byte is sent. No login is asked for, since the key signs in as the paired account. Files, Run, Packages and Device work over it, like Bluetooth. In a browser the Connect tab says plainly that Wi-Fi needs the desktop app or the phone app, since a browser cannot open an SSH connection.

### Improved

- **Logging in is a popup now.** Studio connects first, and asks for an account only if the board is at its login prompt. Leave it empty, or choose Continue as guest, and Studio logs in as guest, which needs no password and cannot use sudo. A wrong password brings the popup back saying why. Home says who is signed in, with Log in (from guest) or Change account. A board that restarts is logged back in with the same account, and sudo uses the password already typed for that account instead of asking again. The account fields that sat on the Connect tab are gone.
- The browser tool's tab icon is the RPCortex mark, like the desktop app and Orbit.

### Fixed

- The Android app said a Pico W or Pico 2 W had no Wi-Fi of its own, and offered no Wi-Fi pairing or update over the air, on firmware 2.0.747 and later: it went by the network bridge, which those images offer too now. It goes by the board.

## v1.5.2, 2026-11-27

### Fixed

- `rpc flash` refuses firmware built for a different board. A Pico 2 and a Pico 2 W have the same chip, so the image for one could be written to the other, which then starts and stops answering. RPCortex images from v2.0.709 on name their board, and `rpc flash` asks the board which it is before writing; `--force` writes it anyway.
- With two boards plugged in, `rpc flash` tells picotool which board to write (by its USB serial number); before, picotool took whichever it found first.
- `rpc flash` uses a board already waiting in BOOTSEL even when nothing has mounted its drive, without needing `--no-reset`.
- A command that restarts the board on purpose (`reboot`, `update online`, `update from-file`, `update rollback --now`) ends with "The board is restarting." instead of an error about the port going away.

## v1.5.1, 2026-11-26

### Fixed

- Forgetting a paired board from its device tab, while it is plugged in, takes this phone's key off it; 1.5.0 said so but offered forget only on the start screen, where no board is connected, so the key always stayed. The key is only taken off the board that was paired (same account and the same SSH key), never another board with an account of the same name. Forgetting from the start screen forgets it on the phone only, and says so.

## v1.5.0, 2026-11-26

### New

- The Android app reaches a board over Wi-Fi. Pair it once while it is connected by USB (device tab, "pair for wi-fi"): the board takes the phone's own SSH key for that account, and the phone keeps the board's address and the fingerprint of its SSH key, read over the cable. From then on it is on the start screen under "over wi-fi", and connects with everything the cable gives: files, packages, firmware, health and commands. A board presenting any other key is refused before anything is sent. Needs the board on firmware v2.0.700 or later, on the same network, with its SSH server on (pairing turns it on). Forgetting a board while connected over USB also takes the phone's key off it.
- The app's name on the phone is "RPC Studio", which fits under its icon.

### Improved

- `rpc` and the Android app say so when a board is already linked to another host tool (one at a time, across the console and Wi-Fi), instead of "the device did not answer".

### Fixed

- A connection that failed part way (the Android app) left the USB port open, so the next try could not open it.

## v1.4.0, 2026-11-26

### New

- The Android app updates itself: Settings shows the version you have and the latest release, and updates in one tap. The download is checked against the release's `SHA256SUMS` and against the app itself (the same app, a newer version) before Android is asked to install it, and Android asks you first. It can look for a new version when the app opens (on by default; a quick call to GitHub, nothing downloaded without you).
- A Settings page on Android (the gear at the top right): updates, the theme (now with the phone's own Material You colours), keeping the screen on while a board is connected (on by default, so a long transfer or firmware update is not cut off), and links to the source and to report a problem.
- RPCortex Studio is in Orbit for Android: it installs and updates it like the other apps.

### Improved

- The Android app looks like Orbit now: boxes with their title in the border, square buttons, a status square on every line, and a confirmation before restarting the board.
- The launcher icon is centred on the mark, and sits inside the round icon shape on every launcher.

## v1.3.1, 2026-11-26

### Fixed

- `rpc flash` recognises RPCortex's RP2350 images from v2.0.697 on, which carry the partition table for A/B firmware and say so in a way the old check did not read.

## v1.3.0, 2026-11-25

### New

- `rpc bridge`: gives every RPCortex board plugged into this computer its connection, all the time, through the board's network port (firmware v2.0.69x and later). Any program on the board can use it, not just commands typed at its console: a background download, a service, a package's own work, a Nova D1 menu. It waits for boards, reconnects when one is unplugged or restarts, and leaves the console free for `rpc term`, Studio and the browser tool. Requests to this computer's own network (the router, other machines) are refused unless `--lan`. `rpc bridge --install` starts it at every login (systemd, launchd or the Windows Startup folder).
- `rpc ports` lists a board's network port, labelled; nothing picks it as a console.

## v1.2.0, 2026-11-25

### Improved

- Sending files is faster on firmware that allows it: `rpc put` (and the Android app) keeps the next piece on its way while the board writes the last (the `window` a board announces in its `READY`, LINK.md). 35 to 51 KB/s on a Pico 2 W; older firmware is sent to as before, one piece at a time.
- The network bridge passes the board's own User-Agent to the server, so a page answers a board going online through Studio the way it would answer the board on Wi-Fi. DuckDuckGo's text version, which the board's `browse` uses for searches, turned the bridge's own agent away.
- After following redirects, the bridge tells the board where the page ended up (`X-RPC-Final-URL`), so `browse` reads relative links against the right address.

## v1.1.0, 2026-11-23

### New

- RPCortex Studio for Android: plug a board into a phone or tablet over USB and get
  the device and its health, files both ways (each one checked with SHA-256),
  packages from the repository, the firmware and an over-the-air update, and a
  command line, in Orbit's themes, with the board's sudo asked for when it is
  needed. The link client is a Kotlin port of this one, held to the same mock
  device in its tests and run against a Pico 2 W; the app has been run against a
  board through an emulator. Its USB driver has not yet run on a phone.

## v1.0.1, 2026-11-23

### Fixed

- A wrong sudo password was asked for again with the same words, so it looked as if nothing had happened. The second and third asks say the last one was refused, in `rpc tui` and at the `rpc` prompt.
- After flashing from `rpc tui`, or an update over the air, the reconnect replaced the "flashed" message with a plain "Connected", so nothing said it had worked. Once the board is back, the status line says what was done and what it runs now.

## v1.0.0, 2026-11-23

The first release of RPCortex Studio on its own. `rpc` and `rpc tui` lived in the
RPCortex repository until now; they move here with their history, and get one
program file per system.

### New

- One program for each system: `rpcortex-studio` opens the full-screen app, and
  `rpcortex-studio <command>` is the `rpc` command (`exec`, `put`, `get`, `install`,
  `backup`, `flash`, `term`, ...).
- `rpc tui`: the device, its files, packages, firmware, logs and tasks, and a
  terminal, on one screen, over the link protocol. Nine colour themes.
- `rpc backup --with-system` keeps the settings, saved Wi-Fi networks, accounts and
  keys, and every backup says what it left out.
- The network bridge (link protocol 3): a board with no network of its own uses
  this computer's connection while `rpc` is attached, for `pkg install`, `update`,
  `wget` and the like. The computer decides what may be fetched: `http` and `https`
  only, checked on every redirect, and never this computer's own services.

### Changed

- `rpc web` opens the browser tool on the RPCortex site. `--dir` (or `RPC_WEB_DIR`)
  still serves a local copy.

### Known issues

- The Windows and macOS programs are built and tested by CI; nobody has run them
  by hand against a board yet. Linux has run against a Pico 2 W.
