"""Studio's mock device (tests/mockdev.py) with the few commands of the firmware it lacks, for the
Android app's tests: `ver` with its Features line, `_pkgs`, `wifi`, `net`, `ssh server`,
`update channel`, `reg`, `swap`. Each prints what the firmware prints (the out_multi formats in
os/shell/*.cpp of the RPCortex v2 repository), so the app's readers are tried on the real shapes.
Nothing here changes tests/mockdev.py, which the desktop tests share.
"""
from mockdev import MockDevice


class FwMock(MockDevice):
    def __init__(self, features="wifi ssh sd tunnel tabs", **kw):
        super().__init__(**kw)
        self.features = features
        self.wifi = {"radio": True, "link": "connected", "network": "home", "rssi": -52,
                     "address": "192.168.1.42", "gateway": "192.168.1.1", "mask": "255.255.255.0"}
        self.saved = ["home", "office"]
        self.visible = [("-52", 6, "WPA2", "home"), ("-70", 11, "WPA2", "neighbour"), ("-80", 1, "Open", "cafe")]
        self.ssh_on = True
        self.ssh_port = 22
        self.channel = ""
        self.reg = {"System.Device_ID": "vela", "Shell.Color": "true", "Update.Keep_Rollback": "false"}
        self.static = False
        self.dns = ["1.1.1.1", ""]
        self.swap_auto = True
        self.joined = []
        self.reg_writes = []

    def c_ver(self, a):
        self.out("RPCortex v2.0.1123-beta (Vela II)\nGCC 14.2.1   Platform: {}\n".format(self.board))
        if self.features is not None:
            self.out("Features: {}\n".format(self.features))

    def c__pkgs(self, a):
        self.out("PKGS_BEGIN\nOS:v2.0.1123:{}\n".format(self.board))
        for k in sorted(self.installed):
            self.out("PKG:{}:{}\n".format(k, self.installed[k]))
        self.out("PKGS_END\n")

    # --- wifi ----------------------------------------------------------------------------
    def c_wifi(self, a):
        sub = a[1] if len(a) > 1 else "status"
        w = self.wifi
        if sub == "status":
            if not w["radio"]:
                self.out("  Radio  : off\n  Use 'wifi scan' or 'wifi connect <ssid>' to bring it up.\n")
                return 0
            self.out("  Radio  : on\n  Link   : \x1b[96m{}\x1b[0m\n  Network: {}\n".format(w["link"], w["network"]))
            self.out("  Signal : \x1b[96m▂▄▆█\x1b[0m  {} dBm  (good)\n".format(w["rssi"]))
            if w["link"] == "connected":
                self.out("  Address: {}\n  Gateway: {}\n  Netmask: {}\n".format(w["address"], w["gateway"], w["mask"]))
            return 0
        if sub == "scan":
            self.out("\n  SIGNAL dBm    CH  SECURITY    SSID\n  ------------------------------------------------------\n")
            for rssi, ch, sec, ssid in self.visible:
                self.out("  \x1b[96m▂▄▆█\x1b[0m   {:>4}  {:>5}  {:<10}  \x1b[96m{}\x1b[0m\n".format(rssi, ch, sec, ssid))
            self.out("\n  {} network(s) found.\n\n".format(len(self.visible)))
            return 0
        if sub == "list":
            if not self.saved:
                self.out("  (no saved networks)\n")
                return 0
            self.out_info("Saved networks:")
            for s in self.saved:
                self.out("  \x1b[96m{:<32}\x1b[0m{}\n".format(s, "  active" if s == w["network"] else ""))
            return 0
        if sub == "connect":
            quiet = len(a) > 2 and a[2] == "-s"
            ssid = " ".join(a[3:] if quiet else a[2:])
            if ssid in self.saved:
                if not quiet:
                    self.out("Using saved password for '{}'.\n".format(ssid))
                self.joined.append(ssid)
                w.update(network=ssid, link="connected")
                self.out_ok("Connected to {}.".format(ssid), "wifi")
                return 0
            self.out_err("No saved password for '{}'. Use 'wifi add' first.".format(ssid))
            return 1
        if sub == "disconnect":
            w.update(network="(none)", link="down")
            self.out_ok("Disconnected.", "wifi")
            return 0
        if sub == "forget":
            ssid = " ".join(a[2:])
            if ssid not in self.saved:
                self.out_err("'{}' is not saved.".format(ssid))
                return 1
            self.saved.remove(ssid)
            self.out_ok("Forgot '{}'.".format(ssid))
            return 0
        if sub == "auto":
            if len(a) < 3:
                self.out("  Autoconnect : {}\n".format(self.reg.get("WiFi.Auto", "false")))
                return 0
            self.reg["WiFi.Auto"] = "true" if a[2] == "on" else "false"
            self.out_ok("Autoconnect {}.".format(a[2]))
            return 0
        self.out_warn("Unknown subcommand '{}'.".format(sub))
        return 1

    # --- net -----------------------------------------------------------------------------
    def c_net(self, a):
        sub = a[1] if len(a) > 1 else "status"
        w = self.wifi
        if sub == "status":
            self.out_info("Network configuration")
            self.out("  Mode      {}\n".format("static" if self.static else "DHCP"))
            self.out("  Address   {}\n".format(w["address"] if w["link"] == "connected" else "(not connected)"))
            if w["link"] == "connected":
                self.out("  Netmask   {}\n  Gateway   {}\n".format(w["mask"], w["gateway"]))
            d = [x for x in self.dns if x]
            self.out("  DNS       {}\n".format(", ".join(d) if d else "(none)"))
            return 0
        if sub == "dhcp":
            self.static = False
            self.out_ok("Set to DHCP. Reconnect for it to take effect.")
            return 0
        if sub == "static" and len(a) >= 5:
            self.static = True
            w.update(address=a[2], mask=a[3], gateway=a[4])
            self.out_ok("Static addressing saved.")
            return 0
        self.out("Usage: net status|dhcp|static <ip> <mask> <gw>|dns <server>\n")
        return 1

    # --- ssh -----------------------------------------------------------------------------
    def c_ssh(self, a):
        if len(a) > 1 and a[1] == "server":
            sub = a[2] if len(a) > 2 else "status"
            if sub == "status":
                if self.ssh_on:
                    self.out_ok("Server on, port {}, 0 of 2 sessions in use.".format(self.ssh_port), "ssh")
                else:
                    self.out_info("Server off.", "ssh")
                return 0
            if sub == "fingerprint":
                self.out("SHA256:q1w2e3r4t5y6u7i8o9p0aAsSdDfFgGhHjJkKlLzZx\n")
                return 0
            if sub in ("on", "off", "port") and not self.elevated:
                self.out_err("'ssh server {}' needs sudo.".format(sub))
                return 1
            if sub == "on":
                self.ssh_on = True
                self.out_ok("Server on, port {}. It starts again at every boot.".format(self.ssh_port), "ssh")
                return 0
            if sub == "off":
                self.ssh_on = False
                self.out_ok("Server off.", "ssh")
                return 0
            if sub == "port" and len(a) > 3:
                self.ssh_port = int(a[3])
                self.out_ok("Port {} from the next start.".format(a[3]), "ssh")
                return 0
        self.out("Usage: ssh server status|on|off|fingerprint|port <n>\n")
        return 1

    # --- update --------------------------------------------------------------------------
    def c_update(self, a):
        if len(a) > 1 and a[1] == "channel":
            if len(a) < 3:
                self.out("  Channel  {}{}\n".format(self.channel or "stable", "" if self.channel else "  (this image's default)"))
                self.out("  stable   milestone releases only: v2.0 \"Vela II\", then v2.1\n")
                self.out("  rolling  every release, betas and release candidates too\n")
                return 0
            if not self.elevated:
                self.out_err("'update channel' needs sudo.")
                return 1
            if a[2] not in ("stable", "rolling", "default"):
                self.out_err("No channel called '{}': stable, rolling or default.".format(a[2]))
                return 1
            self.channel = "" if a[2] == "default" else a[2]
            self.out_ok("This board follows the {} channel.".format(self.channel or "stable"))
            return 0
        self.out("Usage: update check|channel\n")
        return 1

    # --- reg / swap ----------------------------------------------------------------------
    def c_reg(self, a):
        if len(a) >= 3 and a[1] == "get":
            self.out(self.reg.get(a[2], "(unset)") + "\n")
            return 0
        if len(a) >= 4 and a[1] == "set":
            if a[2].startswith("SSH.") and not self.elevated:
                self.out_err("'reg set {}' needs sudo.".format(a[2]))
                return 1
            self.reg[a[2]] = a[3]
            self.reg_writes.append((a[2], a[3]))
            self.out_ok("{}  =  {}".format(a[2], a[3]))
            return 0
        self.out("Usage: reg get <key> | reg set <key> <value>\n")
        return 1

    def c_swap(self, a):
        if len(a) >= 3 and a[1] == "auto" and a[2] in ("on", "off"):
            if not self.elevated:
                self.out_err("'swap auto' needs sudo.")
                return 1
            self.swap_auto = a[2] == "on"
            self.out_ok("Swap.Auto {}.".format(a[2]))
            return 0
        self.out("  Swap.Auto  {}\n".format("on" if self.swap_auto else "off"))
        return 0
