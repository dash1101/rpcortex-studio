package app.novalabs.rpcstudio

import android.app.Application
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbManager
import android.net.Uri
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import app.novalabs.rpcstudio.link.BoardSettings
import app.novalabs.rpcstudio.link.SshAuth
import app.novalabs.rpcstudio.link.SshShell
import app.novalabs.rpcstudio.term.TerminalSession
import app.novalabs.rpcstudio.flash.PicobootFlasher
import app.novalabs.rpcstudio.link.Device
import app.novalabs.rpcstudio.link.DeviceGone
import app.novalabs.rpcstudio.link.Entry
import app.novalabs.rpcstudio.link.Paired
import app.novalabs.rpcstudio.link.PairByAddress
import app.novalabs.rpcstudio.link.Pairing
import app.novalabs.rpcstudio.link.PkgCompat
import app.novalabs.rpcstudio.link.Packages
import app.novalabs.rpcstudio.link.Parse
import app.novalabs.rpcstudio.link.Repo
import app.novalabs.rpcstudio.link.RepoEntry
import app.novalabs.rpcstudio.link.FatApp
import app.novalabs.rpcstudio.link.SshKey
import app.novalabs.rpcstudio.link.SshTransport
import app.novalabs.rpcstudio.link.RpcError
import app.novalabs.rpcstudio.link.quote
import app.novalabs.rpcstudio.link.rnorm
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors

/**
 * One connection to one board, and everything the screens show about it.
 *
 * Every call to the device runs on one worker thread, in order, as in the desktop app: the link
 * protocol is one request at a time. The screens only read this state and ask for jobs.
 */
class Session(app: Application) : AndroidViewModel(app) {
    enum class Conn { OFF, CONNECTING, ON }
    enum class Kind { INFO, OK, WARN, ERR }
    class SudoAsk(val who: String, val attempt: Int, val answer: CompletableFuture<String?>)
    data class Release(val ver: String, val name: String, val size: Long, val url: String)

    private val usb = app.getSystemService(UsbManager::class.java)
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "device") }
    private val net = Executors.newSingleThreadExecutor { r -> Thread(r, "network") }
    private val prefs = app.getSharedPreferences("studio", 0)
    private var dev: Device? = null

    var conn by mutableStateOf(Conn.OFF); private set
    var hello by mutableStateOf<Map<String, String>>(emptyMap()); private set
    var status by mutableStateOf<Parse.Status?>(null); private set
    var name by mutableStateOf(""); private set
    var busy by mutableStateOf<String?>(null); private set
    var progress by mutableStateOf<Float?>(null); private set
    var message by mutableStateOf<Pair<String, Kind>?>(null); private set
    var sudo by mutableStateOf<SudoAsk?>(null); private set
    var theme by mutableStateOf(prefs.getString("theme", "tui") ?: "tui"); private set
    /** Settings: keep the phone's screen on while a board is connected; look for a new Studio at start. */
    var keepScreenOn by mutableStateOf(prefs.getBoolean("keep_screen_on", true)); private set
    var checkAtStart by mutableStateOf(prefs.getBoolean("check_at_start", true)); private set
    var boards by mutableStateOf<List<UsbDevice>>(emptyList()); private set
    /** Boards in BOOTSEL (the boot ROM's own USB mode), which have no RPCortex to talk to but can be written. */
    var bootsel by mutableStateOf<List<UsbDevice>>(emptyList()); private set
    private var pendingFlash: Pair<UsbDevice, Uri>? = null

    // Files
    var cwd by mutableStateOf("/"); private set
    val entries = mutableStateListOf<Entry>()
    // Run
    val runLog = mutableStateListOf<String>()
    // Packages: what the board has, what the repository lists, and what the board says it can run
    var installed by mutableStateOf<List<Packages.Installed>>(emptyList()); private set
    var repo by mutableStateOf<List<RepoEntry>>(emptyList()); private set
    var pkgHost by mutableStateOf<PkgCompat.Host?>(null); private set
    var repoState by mutableStateOf("Loading the repository..."); private set
    // Firmware
    var latest by mutableStateOf<Release?>(null); private set
    // Wi-Fi: boards paired with this phone, and whether the open connection is one of them
    var paired by mutableStateOf(loadPaired()); private set
    var viaWifi by mutableStateOf<Paired?>(null); private set
    private val ticker = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "keepalive") }

    // Terminal: a shell on the board. Over Wi-Fi it is a second SSH connection beside the link; over
    // USB it is the board's console itself, so link mode is left for as long as it is open.
    var terminal by mutableStateOf<TerminalSession?>(null); private set
    var terminalTick by mutableStateOf(0); private set
    var terminalEnded by mutableStateOf<String?>(null); private set
    private var termOnConsole = false

    fun say(text: String, kind: Kind = Kind.INFO) { message = text to kind }
    fun chooseTheme(name: String) { theme = name; prefs.edit().putString("theme", name).apply() }
    fun chooseKeepScreenOn(on: Boolean) { keepScreenOn = on; prefs.edit().putBoolean("keep_screen_on", on).apply() }
    fun chooseCheckAtStart(on: Boolean) { checkAtStart = on; prefs.edit().putBoolean("check_at_start", on).apply() }

    fun scan() { boards = UsbTransport.boards(usb); bootsel = UsbPicoboot.boards(usb) }

    // --- connecting ---------------------------------------------------------------------

    fun connect(device: UsbDevice) = open(device.productName ?: "the board") { UsbTransport(usb, device) }

    /** A paired board, over Wi-Fi: SSH with this phone's key, to the host key pinned when it was paired. */
    fun connectWifi(p: Paired) = open("${p.name} over Wi-Fi", wifi = p) {
        SshTransport(p.host, p.port, p.user, phoneKey(), p.fingerprint)
    }

    /** Debug builds only: a console relayed over TCP (tools/serial_relay.py), for the emulator. */
    fun connectTcp(host: String, port: Int) = open("$host:$port") { app.novalabs.rpcstudio.link.TcpTransport(host, port) }

    private fun open(what: String, wifi: Paired? = null, make: () -> app.novalabs.rpcstudio.link.Transport) {
        if (conn != Conn.OFF) return
        conn = Conn.CONNECTING
        say("Connecting to $what...")
        worker.execute {
            var t: app.novalabs.rpcstudio.link.Transport? = null
            try {
                t = make()
                val d = Device(t, sudoPassword = { askSudo() })
                if (wifi != null) d.connectLinked() else d.connect()
                dev = d
                post {
                    hello = d.hello
                    cwd = d.cwd
                    viaWifi = wifi
                    conn = Conn.ON
                    say("Connected: ${d.hello["os"] ?: "?"} on ${d.hello["board"] ?: "?"}.", Kind.OK)
                }
                refreshAll()
            } catch (e: Exception) {
                // A failed connect leaves the port (or connection) open otherwise.
                try { t?.close() } catch (_: Exception) { }
                dev = null
                post { conn = Conn.OFF; say(e.message ?: e.toString(), Kind.ERR) }
            }
        }
    }

    fun disconnect() {
        terminal?.let { t -> if (termOnConsole) t.detach() else t.close() }
        terminal = null; termOnConsole = false
        worker.execute {
            try { dev?.close() } catch (_: Exception) { }
            dev = null
            post { conn = Conn.OFF; status = null; viaWifi = null; pairedFingerprint = null; say("Disconnected. The board is back at its own prompt.") }
        }
    }

    /** The board went away under a request: unplugged, or restarting. */
    private fun lost(why: String) {
        try { dev?.t?.close() } catch (_: Exception) { }
        dev = null
        post { conn = Conn.OFF; status = null; viaWifi = null; pairedFingerprint = null; say(why, Kind.WARN); scan() }
    }

    private fun askSudo(): String? {
        val d = dev
        val ask = SudoAsk(d?.hello?.get("user") ?: "this account", d?.sudoAttempt ?: 0, CompletableFuture())
        post { sudo = ask }
        return try { ask.answer.get() } finally { post { sudo = null } }
    }

    fun answerSudo(pw: String?) { sudo?.answer?.complete(pw) }

    // --- running jobs ---------------------------------------------------------------------

    private fun post(fn: () -> Unit) = android.os.Handler(android.os.Looper.getMainLooper()).post(fn)

    /** Run [fn] against the device on the worker, with [label] shown while it runs. */
    private fun job(label: String, fn: (Device) -> Unit) {
        val d = dev ?: run { say("Not connected.", Kind.WARN); return }
        if (termOnConsole) { say("The terminal has the board's console. Close it to use this.", Kind.WARN); return }
        post { busy = label; progress = null }
        worker.execute {
            try {
                fn(d)
            } catch (e: DeviceGone) {
                lost(if (viaWifi != null) "The connection to the board was lost (it restarted, or one of you left the Wi-Fi). Connect again from the start screen."
                     else "The board went away (unplugged, or restarting). Plug it back in to reconnect.")
            } catch (e: RpcError) {
                post { say(e.message ?: "failed", Kind.ERR) }
            } catch (e: Exception) {
                post { say(e.toString(), Kind.ERR) }
            } finally {
                post { busy = null; progress = null }
            }
        }
    }

    private fun prog(done: Long, total: Long) {
        val f = if (total > 0) done.toFloat() / total else null
        post { progress = f }
    }

    fun refreshAll() {
        job("reading the device's name") { d ->
            val n = Parse.sysinfo(d.exec("sysinfo").text)["device_id"] ?: ""
            post { name = n }
        }
        refreshStatus(); listDir(cwd); refreshPackages()
    }

    fun refreshStatus() = job("reading the status") { d ->
        val s = Parse.status(d.exec(Parse.STATUS_LINE).text)
        post { status = s }
    }

    // --- flashing a board in BOOTSEL ----------------------------------------------------------

    /**
     * Write the UF2 image at [uri] to a board in BOOTSEL over PICOBOOT, sector by sector, with a read
     * back, then restart it. Only the image's own range is written; the filesystem is left alone.
     * DEVICE-UNCONFIRMED on a phone and on a board: the protocol is tested against a model of the boot
     * ROM, the USB side is not. Asks Android for permission first if the app has none.
     */
    fun flashBootsel(device: UsbDevice, uri: Uri) {
        if (busy != null) return
        if (!usb.hasPermission(device)) {
            pendingFlash = device to uri
            val app = getApplication<Application>()
            val flags = if (android.os.Build.VERSION.SDK_INT >= 31) android.app.PendingIntent.FLAG_MUTABLE else 0
            val pi = android.app.PendingIntent.getBroadcast(app, 0,
                android.content.Intent(MainActivity.ACTION_PERMISSION).setPackage(app.packageName), flags)
            usb.requestPermission(device, pi)
            return
        }
        post { busy = "writing the image"; progress = null }
        worker.execute {
            var pipe: UsbPicoboot? = null
            try {
                val bytes = getApplication<Application>().contentResolver.openInputStream(uri)?.use { it.readBytes() }
                    ?: throw RpcError("Could not read the file.")
                pipe = UsbPicoboot(usb, device)
                val img = PicobootFlasher.flash(pipe, bytes) { done, total -> prog(done.toLong(), total.toLong()) }
                post { say("Written: ${img.chip ?: "the image"}, ${img.blocks - img.skipped} blocks. The board restarts into it.", Kind.OK); scan() }
            } catch (e: Exception) {
                post { say(e.message ?: e.toString(), Kind.ERR) }
            } finally {
                try { pipe?.close() } catch (_: Exception) { }
                post { busy = null; progress = null }
            }
        }
    }

    /** Android answered the permission request that [flashBootsel] made. */
    fun bootselPermission(device: UsbDevice, granted: Boolean) {
        val p = pendingFlash; pendingFlash = null
        if (p == null || p.first.deviceName != device.deviceName) return
        if (granted) flashBootsel(device, p.second) else say("Android did not allow the app to use the board.", Kind.WARN)
    }

    // --- terminal ---------------------------------------------------------------------------

    /**
     * Open a terminal of [cols] x [rows] cells (measured from the view). DEVICE-UNCONFIRMED on a
     * phone and on a board: the emulator, the key encoding and the SSH shell are tested on the JVM;
     * the board's own sshd shell and its console after BYE have not been run from a phone.
     */
    fun openTerminal(cols: Int, rows: Int) {
        val d = dev ?: return
        if (terminal != null || conn != Conn.ON || busy != null) return
        val wifi = viaWifi
        post { busy = "opening the terminal" }
        worker.execute {
            try {
                val t: TerminalSession
                if (wifi != null) {
                    val sh = SshShell(wifi.host, wifi.port, wifi.user, SshAuth.Key(phoneKey()), wifi.fingerprint, cols, rows)
                    t = TerminalSession(sh, cols, rows, remoteResize = { c, r -> sh.resize(c, r) })
                } else {
                    t = TerminalSession(d.leaveLink(), cols, rows)
                    termOnConsole = true
                    t.send("\r".toByteArray())          // the prompt, which the console does not repeat by itself
                }
                t.onChange = { post { terminalTick++ } }
                t.onEnd = { why -> post { terminalEnded = why } }
                post { terminal = t; terminalEnded = null }
            } catch (e: DeviceGone) {
                termOnConsole = false
                lost("The board went away (unplugged, or restarting).")
            } catch (e: Exception) {
                termOnConsole = false
                post { say(e.message ?: e.toString(), Kind.ERR) }
            } finally {
                post { busy = null }
            }
        }
    }

    /** Close the terminal. Over USB this puts the console back into link mode (Ctrl+C first, which a
     *  program still running there ends); if that fails the board is back at its own prompt. */
    fun closeTerminal() {
        val t = terminal ?: return
        terminal = null; terminalEnded = null
        if (!termOnConsole) { worker.execute { t.close() }; return }
        post { busy = "going back to link mode" }
        worker.execute {
            try {
                t.detach()
                dev?.connect()
                termOnConsole = false
                post { say("The terminal is closed.") }
                refreshAll()
            } catch (e: Exception) {
                termOnConsole = false
                lost("The board did not go back to link mode (${e.message ?: "no answer"}). Plug it in again to reconnect.")
            } finally {
                post { busy = null }
            }
        }
    }

    // --- run ------------------------------------------------------------------------------

    fun run(line: String) {
        if (line.isBlank()) return
        post { runLog.add("> $line") }
        job("running $line") { d ->
            val r = d.exec(line, timeoutMs = 120_000)
            val text = Parse.clean(r.text).trimEnd()
            post {
                if (text.isNotEmpty()) runLog.add(text)
                runLog.add(if (r.timedOut) "[stopped after 2 minutes]" else "[rc ${r.rc}]")
                while (runLog.size > 400) runLog.removeAt(0)
            }
        }
    }

    // --- files ----------------------------------------------------------------------------

    fun listDir(path: String) = job("listing $path") { d ->
        val p = rnorm(path, d.cwd)
        val list = d.ls(p).sortedWith(compareBy({ !it.isDir }, { it.name.lowercase() }))
        post { cwd = p; entries.clear(); entries.addAll(list) }
    }

    fun up() { if (cwd != "/") listDir(cwd.substringBeforeLast('/').ifEmpty { "/" }) }

    fun open(e: Entry) { if (e.isDir) listDir(join(cwd, e.name)) }

    private fun join(dir: String, name: String) = if (dir == "/") "/$name" else "$dir/$name"

    fun upload(uri: Uri, name: String) = job("sending $name") { d ->
        val data = getApplication<Application>().contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: throw RpcError("Could not read $name.")
        val dest = join(cwd, name)
        d.put(data, dest) { a, b -> prog(a, b) }
        post { say("Sent $name (${human(data.size.toLong())}), sha256 verified.", Kind.OK) }
        val list = d.ls(cwd).sortedWith(compareBy({ !it.isDir }, { it.name.lowercase() }))
        post { entries.clear(); entries.addAll(list) }
    }

    fun download(e: Entry, uri: Uri) = job("fetching ${e.name}") { d ->
        val data = d.get(join(cwd, e.name)) { a, b -> prog(a, b) }
        getApplication<Application>().contentResolver.openOutputStream(uri)?.use { it.write(data) }
            ?: throw RpcError("Could not write the copy.")
        post { say("Saved ${e.name} (${human(data.size.toLong())}), sha256 verified.", Kind.OK) }
    }

    fun delete(e: Entry) = job("deleting ${e.name}") { d ->
        d.rm(join(cwd, e.name), recursive = e.isDir)
        val list = d.ls(cwd).sortedWith(compareBy({ !it.isDir }, { it.name.lowercase() }))
        post { entries.clear(); entries.addAll(list); say("Deleted ${e.name}.", Kind.OK) }
    }

    fun mkdir(name: String) = job("making $name") { d ->
        d.mkdir(join(cwd, name))
        val list = d.ls(cwd).sortedWith(compareBy({ !it.isDir }, { it.name.lowercase() }))
        post { entries.clear(); entries.addAll(list) }
    }

    // --- packages -------------------------------------------------------------------------

    /** What this board runs (HELLO's own word first, then its name), or null when unknown. */
    val arch: String? get() = Repo.linkArch(hello)

    /** Installed, the repository and the board's features, set against each other. */
    val pkgPlan: Packages.Plan get() = Packages.plan(installed, repo, arch, pkgHost)

    private fun readPackages(d: Device) {
        val got = Packages.readInstalled(d)
        val host = Packages.readHost(d)
        post { installed = got.list; pkgHost = host }
    }

    fun refreshPackages() {
        job("reading the packages") { d -> readPackages(d) }
        net.execute {
            try {
                val list = Repo.parseIndex(fetchText(Repo.DEFAULT), Repo.DEFAULT)
                post { repo = list; repoState = "${list.size} packages in the repository." }
            } catch (e: Exception) {
                post { repoState = "The repository could not be read: ${e.message}"; say(repoState, Kind.WARN) }
            }
        }
    }

    /** Download one package (the build this board runs best), check it against the repository's
     *  SHA-256, and install it. Works for a board with no Wi-Fi: the phone fetches, the board is sent. */
    fun install(entry: RepoEntry, verb: String = "installing") = job("$verb ${entry.name}") { d ->
        val build = Repo.buildFor(entry, arch)
        post { say("${entry.name} ${entry.ver} (${build.target}), downloading...") }
        val data = fetchBytes(build.url)
        val verified = Repo.verify(entry.name, data, build.sha256)
        val r = Packages.install(d, data, entry.name + ".app") { a, b -> prog(a, b) }
        post {
            say(lastLine(r.text, "installed ${entry.name}") + if (r.rc == 0 && !verified) " (the repository gives no checksum for it)" else "",
                if (r.rc == 0) Kind.OK else Kind.ERR)
        }
        readPackages(d)
    }

    /** A package file the person picked: a fat one sends only the build this board runs best. */
    fun installFile(uri: Uri, name: String) = job("sending $name") { d ->
        val bytes = getApplication<Application>().contentResolver.openInputStream(uri)?.use { it.readBytes() }
            ?: throw RpcError("Could not read $name.")
        val (data, note) = FatApp.thinFor(bytes, name, arch)
        note?.let { n -> post { say(n) } }
        val r = Packages.install(d, data, name) { a, b -> prog(a, b) }
        post { say(lastLine(r.text, "installed $name"), if (r.rc == 0) Kind.OK else Kind.ERR) }
        readPackages(d)
    }

    fun remove(name: String) = job("removing $name") { d ->
        val r = Packages.remove(d, name)
        post { say(lastLine(r.text, "removed $name"), Kind.OK) }
        readPackages(d)
    }

    // --- the board's settings: network, SSH, update channel, and the settings panel's rows ---------------

    var bWifi by mutableStateOf<BoardSettings.Wifi?>(null); private set
    var bSaved by mutableStateOf<List<BoardSettings.Saved>>(emptyList()); private set
    var bScan by mutableStateOf<List<BoardSettings.Scanned>?>(null); private set
    var bNet by mutableStateOf<BoardSettings.Net?>(null); private set
    var bSsh by mutableStateOf<BoardSettings.Ssh?>(null); private set
    var bChannel by mutableStateOf<BoardSettings.Channel?>(null); private set
    var bValues by mutableStateOf<Map<String, String>>(emptyMap()); private set

    private fun <T> tryRead(fn: () -> T): T? = try { fn() } catch (e: app.novalabs.rpcstudio.link.LinkError) { null }
        catch (e: RpcError) { if (e is DeviceGone) throw e else null }

    /** Everything the settings tab shows, read with the board's own commands. */
    fun refreshBoard() = job("reading the settings") { d ->
        val wifi = if (hasWifi(hello)) tryRead { BoardSettings.readWifi(d) } else null
        val saved = if (wifi != null) tryRead { BoardSettings.saved(d) } ?: emptyList() else emptyList()
        val net = if (wifi != null) tryRead { BoardSettings.readNet(d) } else null
        val ssh = if (wifi != null) tryRead { BoardSettings.readSsh(d) } else null
        val channel = tryRead { BoardSettings.readChannel(d) }
        val values = tryRead { BoardSettings.readAll(d) } ?: emptyMap()
        post { bWifi = wifi; bSaved = saved; bNet = net; bSsh = ssh; bChannel = channel; bValues = values }
    }

    fun scanWifi() = job("looking for networks") { d ->
        val list = BoardSettings.scan(d)
        post { bScan = list }
    }

    /** Run one change, say what the board said, and read the lot again. */
    private fun change(label: String, fn: (Device) -> String?) = job(label) { d ->
        val said = fn(d)
        if (said != null) post { say(said, Kind.OK) }
        val wifi = if (hasWifi(hello)) tryRead { BoardSettings.readWifi(d) } else null
        val saved = if (wifi != null) tryRead { BoardSettings.saved(d) } ?: emptyList() else emptyList()
        val net = if (wifi != null) tryRead { BoardSettings.readNet(d) } else null
        val ssh = if (wifi != null) tryRead { BoardSettings.readSsh(d) } else null
        val channel = tryRead { BoardSettings.readChannel(d) }
        val values = tryRead { BoardSettings.readAll(d) } ?: bValues
        post { bWifi = wifi; bSaved = saved; bNet = net; bSsh = ssh; bChannel = channel; bValues = values }
    }

    fun joinWifi(ssid: String) = change("joining $ssid") { d -> BoardSettings.join(d, ssid) }
    fun forgetWifi(ssid: String) = change("forgetting $ssid") { d -> BoardSettings.forget(d, ssid); "Forgot $ssid." }
    fun disconnectWifi() = change("disconnecting") { d -> BoardSettings.disconnect(d); "Disconnected from Wi-Fi." }
    fun useDhcp() = change("setting DHCP") { d -> BoardSettings.setDhcp(d); "Set to DHCP. It takes effect when the board reconnects." }
    fun useStatic(ip: String, mask: String, gw: String) = change("setting the address") { d ->
        BoardSettings.setStatic(d, ip, mask, gw); "Static address saved and applied."
    }
    fun setDns(a: String, b: String) = change("setting DNS") { d -> BoardSettings.setDns(d, a, b); "DNS set." }
    fun setSsh(on: Boolean) = change(if (on) "switching SSH on" else "switching SSH off") { d ->
        BoardSettings.setSsh(d, on); if (on) "SSH server on." else "SSH server off."
    }
    fun setSshPort(port: Int) = change("setting the SSH port") { d ->
        BoardSettings.setSshPort(d, port); "SSH port $port from the next start of the server."
    }
    fun setChannel(name: String) = change("setting the update channel") { d ->
        BoardSettings.setChannel(d, name); "This board follows the $name channel. Nothing is installed by changing it."
    }
    fun setRow(row: BoardSettings.Row, value: String) = change("saving ${row.label}") { d ->
        BoardSettings.write(d, row, value); "${row.label} saved."
    }

    // --- firmware -------------------------------------------------------------------------

    fun checkFirmware() {
        net.execute {
            try {
                val j = JSONObject(fetchText(LATEST))
                val board = hello["board"] ?: "pico2_w"
                val arr = j.getJSONArray("packages")
                val e = (0 until arr.length()).map { arr.getJSONObject(it) }.firstOrNull { it.optString("name") == board }
                    ?: throw RpcError("No release is listed for $board.")
                val desc = e.optString("desc")
                val name = Regex("\\bv\\d+\\.\\d+(?:\\.\\d+)?(?:-[a-z0-9]+(?:\\.[0-9]+)*)?").find(desc)?.value ?: "v" + e.optString("ver")
                post { latest = Release(e.optString("ver"), name, e.optLong("size"), e.optString("url")) }
            } catch (e: Exception) {
                post { say("The latest release could not be read: ${e.message}", Kind.WARN) }
            }
        }
    }

    /** The running version in the form the update channel compares ("2.0.676"). */
    val runningComparable: String get() {
        val os = hello["os"] ?: return ""
        val m = Regex("^v?(\\d+)\\.(\\d+)(?:\\.(\\d+))?").find(os) ?: return ""
        val (a, b, c) = m.destructured
        return if (c.isEmpty()) "$a.$b.${hello["build"] ?: "0"}" else "$a.$b.$c"
    }

    /** The board downloads, checks and writes the release itself (it needs Wi-Fi). */
    fun updateOverTheAir(force: Boolean) = job("updating over the air") { d ->
        d.exec(d.sudoLine("update online " + (if (force) "--force " else "") + "--yes"), timeoutMs = 600_000)
        post { say("The board says it is done; if it restarted, plug it back in.", Kind.OK) }
    }

    fun reboot() = job("restarting") { d ->
        val r = d.reboot()
        if (r == null) lost("The board is restarting.") else post { say(r.text.trim(), Kind.ERR) }
    }

    // --- Wi-Fi pairing ----------------------------------------------------------------------

    /** This phone's SSH key: made the first time it is needed, kept in the app's own storage
     *  (not backed up, not readable by other apps). */
    @Synchronized private fun phoneKey(): SshKey {
        val dir = getApplication<Application>().filesDir
        val prv = java.io.File(dir, "ssh_key"); val pub = java.io.File(dir, "ssh_key.pub")
        if (prv.exists() && pub.exists()) return SshKey(prv.readBytes(), pub.readText().trim())
        val k = SshKey.generate("rpcortex-studio@" + (android.os.Build.MODEL ?: "android").replace(Regex("[^A-Za-z0-9_.-]"), "-"))
        prv.writeBytes(k.private); pub.writeText(k.public + "\n")
        return k
    }

    private fun loadPaired(): List<Paired> = try {
        val a = org.json.JSONArray(prefs.getString("paired", "[]"))
        (0 until a.length()).map { a.getJSONObject(it) }.map {
            Paired(it.getString("name"), it.getString("host"), it.optInt("port", 22), it.getString("user"),
                   it.getString("fingerprint"), it.optString("board"))
        }
    } catch (_: Exception) { emptyList() }

    private fun savePaired(list: List<Paired>) {
        val a = org.json.JSONArray()
        for (p in list) a.put(JSONObject().put("name", p.name).put("host", p.host).put("port", p.port)
            .put("user", p.user).put("fingerprint", p.fingerprint).put("board", p.board))
        prefs.edit().putString("paired", a.toString()).apply()
        paired = list
    }

    /** Pairing, over the USB connection: this phone's key goes into the account's authorized_keys,
     *  and the board's address and SSH host key are kept. Pairing again refreshes the address. */
    fun pairWifi() = job("pairing for Wi-Fi") { d ->
        val p = Pairing.pair(d, phoneKey())
        post {
            savePaired(paired.filterNot { it.fingerprint == p.fingerprint && it.user == p.user } + p)
            say("Paired: ${p.name} at ${p.host}. It is on the start screen under Wi-Fi.", Kind.OK)
        }
    }

    /** Forget a board here, and take this phone's key off it when it is connected now. */
    fun forget(p: Paired) {
        val d = dev
        // Only the board this is: plugged in by USB, same account, and the same SSH key as was
        // paired. Two boards with a "dash" account must not lose each other's pairing.
        val here = d != null && viaWifi == null && d.hello["user"] == p.user && pairedFingerprint == p.fingerprint
        savePaired(paired.filterNot { it == p })
        if (here) job("taking this phone's key off the board") { dd ->
            Pairing.unpair(dd, phoneKey())
            post { say("Forgotten, and this phone's key is off ${p.name}.", Kind.OK) }
        } else say("Forgotten here. Its key stays on the board until you remove it there (~/.ssh/authorized_keys), " +
                   "or forget it from its device tab while it is plugged in.")
    }

    // --- pairing by address (a tailnet's 100.x, or any IP or name, with a port) ---------------------

    /** Where "add by address" is: nothing yet, looking at an address, a host key to check, or pairing. */
    sealed class Addr {
        object Idle : Addr()
        class Looking(val what: String) : Addr()
        class Seen(val seen: PairByAddress.Seen) : Addr()
        class Pairing(val seen: PairByAddress.Seen) : Addr()
    }
    var addr by mutableStateOf<Addr>(Addr.Idle); private set

    /** Step 1: read the board's SSH host key, nothing more is sent. The person checks it on the board. */
    fun lookAtAddress(host: String, port: String) {
        val target = try { PairByAddress.parse(host, port) } catch (e: RpcError) { say(e.message ?: "that is not an address", Kind.WARN); return }
        addr = Addr.Looking("${target.host}:${target.port}")
        say("Looking at ${target.host}:${target.port}...")
        net.execute {
            try {
                val seen = PairByAddress.look(target)
                post { addr = Addr.Seen(seen); say("Check the fingerprint against 'ssh server fingerprint' on the board.") }
            } catch (e: Exception) {
                post { addr = Addr.Idle; say(e.message ?: e.toString(), Kind.ERR) }
            }
        }
    }

    fun cancelAddress() { if (addr !is Addr.Pairing) addr = Addr.Idle }

    /** Step 2: sign in once with the account's password, to the board whose key was checked, give it
     *  this phone's key, and connect with that key. The password is not kept. */
    fun pairAtAddress(user: String, password: String) {
        val seen = (addr as? Addr.Seen)?.seen ?: return
        addr = Addr.Pairing(seen)
        say("Signing in to ${seen.target.host} as $user...")
        net.execute {
            try {
                val p = PairByAddress.pair(seen.target, user.trim(), password, seen.fingerprint, phoneKey())
                post {
                    savePaired(paired.filterNot { it.fingerprint == p.fingerprint && it.user == p.user } + p)
                    addr = Addr.Idle
                    say("Paired: ${p.name} at ${p.host}. Connecting with this phone's key...", Kind.OK)
                    connectWifi(p)
                }
            } catch (e: Exception) {
                post { addr = Addr.Seen(seen); say(e.message ?: e.toString(), Kind.ERR) }
            }
        }
    }

    fun setAddress(p: Paired, host: String) {
        val h = host.trim()
        if (h.isEmpty()) return
        savePaired(paired.map { if (it == p) it.copy(host = h) else it })
    }

    fun isPaired(): Paired? {
        val fp = pairedFingerprint ?: return null
        return paired.firstOrNull { it.fingerprint == fp && it.user == hello["user"] }
    }
    /** The connected board's SSH fingerprint, read once per connection (for "already paired"). */
    var pairedFingerprint by mutableStateOf<String?>(null); private set
    fun readFingerprint() = job("reading the board's SSH key") { d ->
        val fp = Regex("SHA256:[A-Za-z0-9+/]+").find(d.exec("ssh server fingerprint").text)?.value
        post { pairedFingerprint = fp }
    }

    init {
        // Over Wi-Fi the board ends link mode after 90 s with no request (a phone that walked
        // away closes nothing); a PING every 30 s while idle keeps an open connection open.
        ticker.scheduleWithFixedDelay({
            if (viaWifi != null && dev != null && busy == null) worker.execute {
                try { dev?.link?.ping() } catch (_: DeviceGone) {
                    lost("The connection to the board was lost (it restarted, or one of you left the Wi-Fi). Connect again from the start screen.")
                } catch (_: Exception) { }
            }
        }, 30, 30, java.util.concurrent.TimeUnit.SECONDS)
    }

    override fun onCleared() {
        try { terminal?.close() } catch (_: Exception) { }
        try { dev?.close() } catch (_: Exception) { }
        worker.shutdownNow(); net.shutdownNow(); ticker.shutdownNow()
    }

    companion object {
        const val LATEST = "https://raw.githubusercontent.com/dash1101/RPCortex/main/releases/latest.json"

        fun fetchText(url: String): String {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10_000; c.readTimeout = 20_000
            c.setRequestProperty("User-Agent", "rpcortex-studio-android")
            try {
                if (c.responseCode != 200) throw RpcError("HTTP ${c.responseCode}")
                return c.inputStream.use { String(it.readBytes(), Charsets.UTF_8) }
            } finally { c.disconnect() }
        }

        fun fetchBytes(url: String): ByteArray {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = 10_000; c.readTimeout = 30_000
            c.setRequestProperty("User-Agent", "rpcortex-studio-android")
            try {
                if (c.responseCode != 200) throw RpcError("HTTP ${c.responseCode} for $url")
                return c.inputStream.use { it.readBytes() }
            } finally { c.disconnect() }
        }

        fun human(n: Long): String = when {
            n >= 1024 * 1024 -> "%.1f MB".format(n / 1048576.0)
            n >= 1024 -> "%.1f KB".format(n / 1024.0)
            else -> "$n B"
        }

        fun lastLine(text: String, fallback: String): String =
            Parse.clean(text).trim().lines().lastOrNull { it.isNotBlank() }?.trim()?.trimStart('[', '@', ']', '!', ':', ' ')
                ?.removePrefix("] ")?.ifEmpty { fallback } ?: fallback

    }
}
