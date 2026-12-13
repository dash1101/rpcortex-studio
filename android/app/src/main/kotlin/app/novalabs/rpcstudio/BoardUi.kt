package app.novalabs.rpcstudio

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.novalabs.rpcstudio.link.BoardSettings

/**
 * The board's settings: its network (Wi-Fi, address, SSH), the update channel, and the rows of its own
 * `settings` panel. Everything is read and changed by running the board's commands over the link, as
 * typed at its prompt; nothing writes the registry file.
 *
 * DEVICE-UNCONFIRMED on a phone and on a board: the readers and the writers are tested on the JVM
 * against a mock that prints what the firmware's commands print.
 */
@Composable internal fun BoardScreen(s: Session) {
    LaunchedEffect(Unit) { s.refreshBoard() }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (hasWifi(s.hello)) {
            WifiSection(s)
            AddressSection(s)
            SshSection(s)
        } else {
            LegendBox("network") { Note("This board has no Wi-Fi of its own, so it has no network to set here.") }
        }
        UpdatesSection(s)
        RowsSection(s)
        Spacer(Modifier.height(16.dp))
    }
}

@Composable private fun WifiSection(s: Session) {
    val p = LocalPalette.current
    var forgetting by remember { mutableStateOf<String?>(null) }
    val w = s.bWifi
    LegendBox("wi-fi", right = if (w?.connected == true) "connected" else "") {
        if (w == null) Row { Spinner(); Spacer(Modifier.width(8.dp)); Txt("reading...", color = p.muted, size = 13.sp) } else {
            Kv("radio", if (w.radio) "on" else "off")
            Kv("network", w.network.ifEmpty { "-" })
            if (w.connected) {
                Kv("signal", (w.dbm?.let { "$it dBm" } ?: "-"))
                Kv("address", w.address ?: "-")
            } else Kv("link", w.link.ifEmpty { "-" })
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TuiButton("look for networks", enabled = s.busy == null) { s.scanWifi() }
            if (w?.connected == true) TuiButton("disconnect", kind = Kind.DANGER, enabled = s.busy == null) { s.disconnectWifi() }
        }
        val saved = s.bSaved
        Spacer(Modifier.height(8.dp))
        Txt("saved on the board", color = p.legend, size = 12.5.sp)
        if (saved.isEmpty()) Note("None.")
        for (n in saved) {
            Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                Square(if (n.active) p.ok else p.off, hollow = !n.active); Spacer(Modifier.width(8.dp))
                Txt(n.ssid, Modifier.weight(1f), maxLines = 1)
                if (!n.active) TuiButton("join", kind = Kind.GO, enabled = s.busy == null) { s.joinWifi(n.ssid) }
                Spacer(Modifier.width(6.dp))
                Txt("forget", Modifier.clickable { forgetting = n.ssid }.padding(6.dp), color = p.down, size = 12.5.sp)
            }
        }
        val seen = s.bScan
        if (seen != null) {
            Spacer(Modifier.height(8.dp))
            Txt("in range", color = p.legend, size = 12.5.sp)
            if (seen.isEmpty()) Note("No networks were found.")
            for (n in seen) {
                val known = saved.any { it.ssid == n.ssid }
                Row(Modifier.fillMaxWidth().padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Txt(n.ssid, maxLines = 1)
                        Txt("${n.dbm} dBm · channel ${n.channel} · ${n.security}", color = p.muted, size = 12.sp)
                    }
                    if (known) TuiButton("join", kind = Kind.GO, enabled = s.busy == null) { s.joinWifi(n.ssid) }
                }
            }
        }
        Spacer(Modifier.height(6.dp))
        Note("A network the board has no password for is added at the board's own prompt (wifi add <name>): the link " +
             "cannot answer a password question. Once saved it joins from here.")
    }
    forgetting?.let { n ->
        Confirm("Forget the saved network $n on the board?", yes = "forget", danger = true,
                onYes = { s.forgetWifi(n); forgetting = null }, onNo = { forgetting = null })
    }
}

@Composable private fun AddressSection(s: Session) {
    val p = LocalPalette.current
    val n = s.bNet
    var editing by remember { mutableStateOf(false) }
    var ip by remember { mutableStateOf("") }
    var mask by remember { mutableStateOf("255.255.255.0") }
    var gw by remember { mutableStateOf("") }
    var dns1 by remember { mutableStateOf("") }
    LegendBox("address") {
        if (n == null) Row { Spinner(); Spacer(Modifier.width(8.dp)); Txt("reading...", color = p.muted, size = 13.sp) } else {
            Kv("mode", if (n.dhcp) "DHCP" else "static")
            Kv("address", n.address ?: "-")
            Kv("netmask", n.netmask ?: "-"); Kv("gateway", n.gateway ?: "-")
            Kv("dns", n.dns.joinToString(", ").ifEmpty { "-" })
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (n?.dhcp == false) TuiButton("use dhcp", kind = Kind.GO, enabled = s.busy == null) { s.useDhcp() }
            TuiButton(if (editing) "close" else "set by hand") { editing = !editing }
        }
        if (editing) {
            Spacer(Modifier.height(8.dp))
            Note("A wrong static address is a board that will not come back on the network: check these before saving.")
            Spacer(Modifier.height(6.dp))
            Field(ip, { ip = it }, "address, 10.1.1.50"); Spacer(Modifier.height(4.dp))
            Field(mask, { mask = it }, "netmask"); Spacer(Modifier.height(4.dp))
            Field(gw, { gw = it }, "gateway, 10.1.1.1"); Spacer(Modifier.height(6.dp))
            TuiButton("save the address", kind = Kind.GO, enabled = s.busy == null && ip.isNotBlank() && gw.isNotBlank()) {
                s.useStatic(ip, mask, gw)
            }
            Spacer(Modifier.height(8.dp))
            Field(dns1, { dns1 = it }, "dns server, 1.1.1.1"); Spacer(Modifier.height(6.dp))
            TuiButton("set dns", enabled = s.busy == null && dns1.isNotBlank()) { s.setDns(dns1, "") }
        }
    }
}

@Composable private fun SshSection(s: Session) {
    val p = LocalPalette.current
    val ssh = s.bSsh
    var confirmOff by remember { mutableStateOf(false) }
    var port by remember { mutableStateOf("") }
    LegendBox("ssh server") {
        if (ssh == null) Row { Spinner(); Spacer(Modifier.width(8.dp)); Txt("reading...", color = p.muted, size = 13.sp) } else {
            Kv("state", if (ssh.on) "on" else "off")
            ssh.port?.let { Kv("port", it.toString()) }
            ssh.sessions?.let { Kv("sessions", it) }
        }
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (ssh?.on == true) TuiButton("switch off", kind = Kind.DANGER, enabled = s.busy == null) {
                if (BoardSettings.endsThisSession(s.viaWifi != null, true)) confirmOff = true else s.setSsh(false)
            } else TuiButton("switch on", kind = Kind.GO, enabled = s.busy == null && ssh != null) { s.setSsh(true) }
        }
        Spacer(Modifier.height(6.dp))
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(port, { port = it.filter(Char::isDigit).take(5) }, "port", modifier = Modifier.width(96.dp))
            TuiButton("set port", enabled = s.busy == null && port.toIntOrNull() in 1..65535) { s.setSshPort(port.toInt()) }
        }
        Note("Needs sudo. A new port starts the next time the server does. This is how the phone, Studio on a computer " +
             "and ssh reach the board over the network.")
    }
    if (confirmOff) Confirm("This phone is connected to the board over SSH. Switching the server off ends this connection, " +
        "and the board can then only be reached by USB until it is switched on again.", yes = "switch off", danger = true,
        onYes = { confirmOff = false; s.setSsh(false) }, onNo = { confirmOff = false })
}

@Composable private fun UpdatesSection(s: Session) {
    val p = LocalPalette.current
    val c = s.bChannel
    LegendBox("update channel") {
        if (c == null) Note("This firmware does not say which channel it follows.") else {
            Kv("following", c.name + if (c.isDefault) " (this image's default)" else "")
            Spacer(Modifier.height(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (name in listOf("stable", "rolling")) {
                    TuiButton(name, kind = if (c.name == name) Kind.PRIMARY else Kind.NORMAL, enabled = s.busy == null && c.name != name) { s.setChannel(name) }
                }
                if (!c.isDefault) TuiButton("image default", enabled = s.busy == null) { s.setChannel("default") }
            }
            Note("Stable follows milestone releases only; rolling follows every build, betas and release candidates too. " +
                 "Changing it installs nothing. Needs sudo.")
        }
    }
}

@Composable private fun RowsSection(s: Session) {
    val p = LocalPalette.current
    var editing by remember { mutableStateOf<BoardSettings.Row?>(null) }
    var text by remember { mutableStateOf("") }
    for (group in BoardSettings.rows.map { it.group }.distinct()) {
        LegendBox(group) {
            for (r in BoardSettings.rows.filter { it.group == group }) {
                val v = s.bValues[r.key] ?: BoardSettings.defaultOf(r, s.hello["board"])
                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                    if (r.kind == BoardSettings.Kind.BOOL) {
                        Check(v == "true", r.label, r.help) { s.setRow(r, if (v == "true") "false" else "true") }
                    } else {
                        Row(Modifier.fillMaxWidth().clickable { editing = r; text = v }, verticalAlignment = Alignment.CenterVertically) {
                            Txt(r.label, Modifier.weight(1f))
                            Txt(v.ifEmpty { "(not set)" }, color = p.accent, size = 13.sp, maxLines = 1)
                        }
                        Txt(r.help, color = p.muted, size = 12.sp)
                    }
                }
            }
        }
    }
    editing?.let { r ->
        androidx.compose.ui.window.Dialog(onDismissRequest = { editing = null }) {
            Column(Modifier.border(1.dp, p.lineHi).background(p.bg).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Txt(r.label, bold = true)
                Note(r.help)
                Field(text, { text = it }, r.label, onDone = { s.setRow(r, text); editing = null })
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TuiButton("save", kind = Kind.GO) { s.setRow(r, text); editing = null }
                    TuiButton("cancel") { editing = null }
                }
            }
        }
    }
}

