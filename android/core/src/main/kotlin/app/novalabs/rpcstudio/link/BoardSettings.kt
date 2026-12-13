package app.novalabs.rpcstudio.link

/**
 * What the board's `settings` panel offers, and the network around it (Wi-Fi, address, SSH, update
 * channel), read and changed only by running the board's own commands over the link, as typed at its
 * prompt: nothing here opens the registry file. A setting that has a command of its own (`wifi auto`,
 * `swap auto`, `net`, `ssh server`, `update channel`) goes through that command; the rest of the
 * panel's rows have no command but `reg get` and `reg set`, which the board checks (its permissions,
 * the keys it keeps to sudo) and saves, as for any account at its prompt.
 *
 * The output shapes are the firmware's own (os/shell/net.cpp, sshd.cpp, update.cpp); the readers are
 * tried on exactly those shapes.
 */
object BoardSettings {
    // --- the panel's rows ----------------------------------------------------------------------

    enum class Kind { BOOL, TEXT, INT }

    /** How a row is changed: `reg set`, or the command that owns it. */
    enum class Via { REG, WIFI_AUTO, SWAP_AUTO }

    data class Row(val group: String, val label: String, val key: String, val kind: Kind, val def: String?,
                   val help: String, val via: Via = Via.REG, val min: Int? = null, val max: Int? = null)

    /** os/apps/settings/settings.cpp kRows, in its order. A null default is the board's own (scrollback). */
    val rows: List<Row> = listOf(
        Row("system", "Device name", "System.Device_ID", Kind.TEXT, "vela", "Shown in the prompt"),
        Row("system", "Owner", "System.Owner", Kind.TEXT, "", "Shown in sysinfo"),
        Row("system", "Verbose boot", "System.Verbose_Boot", Kind.BOOL, "false", "Print each step at boot"),
        Row("time", "UTC offset", "System.TZ_Offset", Kind.INT, "0", "Whole hours, -12 to 14", min = -12, max = 14),
        Row("time", "NTP at boot", "System.NTP_Boot", Kind.BOOL, "false", "Set the clock over the network"),
        Row("network", "Wi-Fi autoconnect", "WiFi.Auto", Kind.BOOL, "false", "Rejoin a saved network at boot", Via.WIFI_AUTO),
        Row("updates", "Keep rollback", "Update.Keep_Rollback", Kind.BOOL, "false",
            "Save the old firmware on update (uses flash; RP2350 keeps it anyway)"),
        Row("memory", "Auto paging", "Swap.Auto", Kind.BOOL, "true", "Page idle memory to flash", Via.SWAP_AUTO),
        Row("shell", "Colour", "Shell.Color", Kind.BOOL, "true", "ANSI colour in output"),
        Row("shell", "History size", "Shell.History", Kind.INT, "50", "Lines of command history", min = 0, max = 10_000),
        Row("shell", "Idle logout", "Shell.Idle_Logout", Kind.INT, "0", "Minutes without typing; 0 is off", min = 0, max = 100_000),
        Row("tabs", "Bar widgets", "Tabs.Widgets", Kind.TEXT, "clock,cpu,mem,free,io",
            "Right of the tabs, in order; the last go first"),
        Row("tabs", "Prefix key", "Tabs.Prefix", Kind.TEXT, "b", "Ctrl+this letter, then a command"),
        Row("tabs", "Mouse", "Tabs.Mouse", Kind.BOOL, "true", "Clicks pick tabs; Shift+drag selects text"),
        Row("tabs", "Scrollback", "Tabs.Scrollback", Kind.INT, null, "KB of history each tab keeps, up to 64; 0 is off",
            min = 0, max = 64),
    )

    /** Tabs.Scrollback's default is per board (core/scrollback.h): none on a Pico W, whose heap is
     *  100 KB, 4 KB on a Pico, 16 on the RP2350 boards. */
    fun scrollbackDefault(board: String?): String = when (board) { "pico_w" -> "0"; "pico" -> "4"; else -> "16" }

    fun defaultOf(r: Row, board: String?): String = r.def ?: scrollbackDefault(board)

    private const val VAL_MAX = 96            // a registry value is at most 96 characters

    /** The value to send for [value] in row [r], or an [RpcError] saying what is wrong with it. */
    fun check(r: Row, value: String): String {
        val v = value.trim()
        return when (r.kind) {
            Kind.BOOL -> if (v == "true" || v == "false") v else throw RpcError("${r.label} is on or off.")
            Kind.INT -> {
                val n = v.toIntOrNull() ?: throw RpcError("${r.label} is a whole number.")
                if (r.min != null && n < r.min || r.max != null && n > r.max)
                    throw RpcError("${r.label} is ${r.min} to ${r.max}.")
                n.toString()
            }
            Kind.TEXT -> {
                if (v.length > VAL_MAX) throw RpcError("${r.label} is at most $VAL_MAX characters.")
                if (v.any { it.code < 32 || it.code == 127 }) throw RpcError("${r.label} cannot hold control characters.")
                if (r.key == "Tabs.Prefix" && !Regex("^[a-z]$").matches(v)) throw RpcError("The prefix key is one letter, a to z.")
                v
            }
        }
    }

    private fun marker(i: Int) = "--rpcset-$i--"

    /** Every row's value, in one round trip: `reg get` for each, a default where it is unset. */
    fun readAll(d: Device): Map<String, String> {
        val board = d.hello["board"]
        val line = rows.indices.joinToString(" ; ") { "echo ${marker(it)} ; reg get ${rows[it].key}" }
        val text = Parse.clean(d.exec(line).text)
        val out = LinkedHashMap<String, String>()
        for ((i, r) in rows.withIndex()) {
            val from = text.indexOf(marker(i)).takeIf { it >= 0 }?.let { it + marker(i).length }
            val to = if (i + 1 < rows.size) text.indexOf(marker(i + 1)) else text.length
            val v = if (from == null || to < from) "(unset)" else text.substring(from, to).trim()
            out[r.key] = if (v == "(unset)" || v.isEmpty() && r.kind != Kind.TEXT) defaultOf(r, board) else v
        }
        return out
    }

    /** Change one row. Returns the board's own answer line. */
    fun write(d: Device, r: Row, value: String): String {
        val v = check(r, value)
        val line = when (r.via) {
            Via.REG -> "reg set ${r.key} ${quote(v)}"
            Via.WIFI_AUTO -> "wifi auto ${if (v == "true") "on" else "off"}"
            Via.SWAP_AUTO -> d.sudoLine("swap auto ${if (v == "true") "on" else "off"}")   // sudo: it changes Swap.Auto
        }
        val res = d.check(line)
        return Parse.clean(res.text).trim().lines().lastOrNull { it.isNotBlank() }.orEmpty()
    }

    // --- Wi-Fi -----------------------------------------------------------------------------------

    data class Wifi(val radio: Boolean, val link: String, val network: String, val dbm: Int?, val address: String?,
                    val gateway: String?, val netmask: String?) {
        val connected: Boolean get() = link == "connected"
    }

    /** `wifi status`: "  Radio  : on / Link   : connected / Network: home / Signal : ▂▄▆█  -52 dBm  (good) /
     *  Address: ..." */
    fun parseWifi(text: String): Wifi {
        val t = Parse.clean(text)
        fun field(name: String) = Regex("^\\s*$name\\s*:\\s*(.*?)\\s*$", RegexOption.MULTILINE).find(t)?.groupValues?.get(1)
        val radio = field("Radio")?.startsWith("on") == true
        return Wifi(radio, field("Link") ?: "", field("Network") ?: "",
                    Regex("(-?\\d+) dBm").find(field("Signal") ?: "")?.groupValues?.get(1)?.toIntOrNull(),
                    field("Address"), field("Gateway"), field("Netmask"))
    }

    data class Scanned(val ssid: String, val dbm: Int, val channel: Int, val security: String) {
        val open: Boolean get() = security == "open"
    }

    /** `wifi scan`: a row per network under SIGNAL dBm CH SECURITY SSID. */
    fun parseScan(text: String): List<Scanned> {
        val out = ArrayList<Scanned>()
        for (ln in Parse.clean(text).split("\n")) {
            val m = Regex("^\\s*\\S+\\s+(-?\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(.+?)\\s*$").find(ln) ?: continue
            if (ln.contains("SIGNAL")) continue
            out.add(Scanned(m.groupValues[4], m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3]))
        }
        return out.sortedByDescending { it.dbm }
    }

    data class Saved(val ssid: String, val active: Boolean)

    /** `wifi list`: "Saved networks:" then "  name   active". */
    fun parseSaved(text: String): List<Saved> {
        val out = ArrayList<Saved>()
        for (ln in Parse.clean(text).split("\n")) {
            if (!ln.startsWith("  ") || ln.contains("(no saved networks)")) continue
            val s = ln.trim()
            if (s.isEmpty()) continue
            val active = s.endsWith("  active")
            out.add(Saved(if (active) s.removeSuffix("active").trimEnd() else s, active))
        }
        return out
    }

    fun readWifi(d: Device): Wifi = parseWifi(d.exec("wifi status").text)
    fun scan(d: Device): List<Scanned> = parseScan(d.check("wifi scan", 30_000).text)
    fun saved(d: Device): List<Saved> = parseSaved(d.exec("wifi list").text)

    /** Join a SAVED network, with the password the board kept. A network the board has no password
     *  for is not joined from here: `wifi connect` and `wifi add` ask for it at the board's own
     *  prompt, and a link request has no way to answer (that would take a firmware change). */
    fun join(d: Device, ssid: String): String {
        val r = d.exec("wifi connect -s ${quote(ssid)}", timeoutMs = 60_000)
        val text = Parse.clean(r.text).trim().lines().lastOrNull { it.isNotBlank() }.orEmpty()
        if (r.rc != 0) throw RpcError(text.ifEmpty { "Could not join $ssid." })
        return text
    }

    fun forget(d: Device, ssid: String) { d.check("wifi forget ${quote(ssid)}") }
    fun disconnect(d: Device) { d.check("wifi disconnect") }

    // --- addressing ------------------------------------------------------------------------------

    data class Net(val dhcp: Boolean, val address: String?, val netmask: String?, val gateway: String?, val dns: List<String>)

    /** `net status`: "  Mode  DHCP / Address  ... / DNS  a, b". */
    fun parseNet(text: String): Net {
        val t = Parse.clean(text)
        fun field(name: String) = Regex("^\\s*$name\\s+(.*?)\\s*$", RegexOption.MULTILINE).find(t)?.groupValues?.get(1)
        val addr = field("Address")?.takeIf { it.first().isDigit() }
        val dns = (field("DNS") ?: "").split(",").map { it.trim() }.filter { it.isNotEmpty() && it.first().isDigit() }
        return Net(field("Mode")?.lowercase() != "static", addr, field("Netmask"), field("Gateway"), dns)
    }

    fun readNet(d: Device): Net = parseNet(d.exec("net status").text)

    fun validIp(s: String): Boolean = Regex("^(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matchEntire(s.trim())
        ?.groupValues?.drop(1)?.all { it.toInt() in 0..255 } == true

    fun setDhcp(d: Device) { d.check("net dhcp") }

    /** The board checks these too; a typo is caught here first, in words, since a wrong static
     *  address is a board that will not come back on the network. */
    fun setStatic(d: Device, ip: String, mask: String, gw: String) {
        if (!validIp(ip)) throw RpcError("'$ip' is not an address.")
        if (!validIp(mask)) throw RpcError("'$mask' is not a netmask.")
        if (!validIp(gw)) throw RpcError("'$gw' is not a gateway.")
        d.check("net static ${ip.trim()} ${mask.trim()} ${gw.trim()}")
    }

    fun setDns(d: Device, first: String, second: String = "") {
        if (!validIp(first)) throw RpcError("'$first' is not an address.")
        if (second.isNotBlank() && !validIp(second)) throw RpcError("'$second' is not an address.")
        d.check("net dns ${first.trim()}" + if (second.isNotBlank()) " ${second.trim()}" else "")
    }

    fun clearDns(d: Device) { d.check("net dns clear") }

    // --- SSH server ------------------------------------------------------------------------------

    data class Ssh(val on: Boolean, val port: Int?, val sessions: String?)

    /** `ssh server status`: "Server on, port 22, 1 of 2 sessions in use." or "Server off." */
    fun parseSsh(text: String): Ssh {
        val t = Parse.clean(text)
        val on = Regex("Server on").containsMatchIn(t)
        return Ssh(on, Regex("port (\\d+)").find(t)?.groupValues?.get(1)?.toIntOrNull(),
                   Regex("(\\d+ of \\d+) sessions").find(t)?.groupValues?.get(1))
    }

    fun readSsh(d: Device): Ssh = parseSsh(d.exec("ssh server status").text)

    /** Switch the SSH server on or off (sudo). Off ends every SSH session, this one's included
     *  when the phone is connected that way: the caller says so first ([endsThisSession]). */
    fun setSsh(d: Device, on: Boolean) { d.check(d.sudoLine("ssh server " + if (on) "on" else "off")) }

    fun setSshPort(d: Device, port: Int) {
        if (port !in 1..65535) throw RpcError("A port is 1 to 65535.")
        d.check(d.sudoLine("ssh server port $port"))
    }

    fun endsThisSession(overSsh: Boolean, turningOff: Boolean) = overSsh && turningOff

    // --- update channel --------------------------------------------------------------------------

    data class Channel(val name: String, val isDefault: Boolean)

    /** `update channel`: "  Channel  stable  (this image's default)". */
    fun parseChannel(text: String): Channel? {
        val m = Regex("^\\s*Channel\\s+(\\w+)(\\s+\\(this image's default\\))?", RegexOption.MULTILINE).find(Parse.clean(text)) ?: return null
        return Channel(m.groupValues[1], m.groupValues[2].isNotEmpty())
    }

    fun readChannel(d: Device): Channel? = parseChannel(d.exec("update channel").text)

    /** "stable", "rolling" or "default" (this image's own). Changing it installs nothing. */
    fun setChannel(d: Device, name: String) {
        if (name !in setOf("stable", "rolling", "default")) throw RpcError("No channel called '$name': stable, rolling or default.")
        d.check(d.sudoLine("update channel $name"))
    }
}
