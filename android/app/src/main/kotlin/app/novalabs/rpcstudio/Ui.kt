package app.novalabs.rpcstudio

import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import app.novalabs.rpcstudio.link.Entry
import app.novalabs.rpcstudio.link.Packages
import app.novalabs.rpcstudio.link.Parse

// --- small pieces ----------------------------------------------------------------------------

@Composable internal fun Kv(k: String, v: String, vColor: Color = LocalPalette.current.text) {
    Row(Modifier.fillMaxWidth().padding(vertical = 2.dp)) {
        Txt(k, Modifier.width(96.dp), color = LocalPalette.current.muted, size = 13.sp)
        Txt(v, color = vColor, size = 13.sp)
    }
}

@Composable internal fun Bar(frac: Float, label: String) {
    val p = LocalPalette.current
    Column {
        // [██████░░░░] in the theme's colours, as a bar of blocks would draw at a terminal
        Box(Modifier.fillMaxWidth().height(8.dp).border(1.dp, p.line)) {
            Box(Modifier.fillMaxWidth(frac.coerceIn(0f, 1f)).height(8.dp).background(p.accent))
        }
        Txt(label, Modifier.padding(top = 3.dp), color = p.muted, size = 12.sp)
    }
}

@Composable internal fun Note(text: String) = Txt(text, color = LocalPalette.current.muted, size = 12.5.sp)

@Composable internal fun Field(value: String, onChange: (String) -> Unit, hint: String, secret: Boolean = false,
                              onDone: () -> Unit = {}, modifier: Modifier = Modifier) {
    val p = LocalPalette.current
    Box(modifier.border(1.dp, p.lineHi).padding(horizontal = 10.dp, vertical = 8.dp)) {
        if (value.isEmpty()) Txt(hint, color = p.off)
        BasicTextField(value, onChange, singleLine = true, cursorBrush = SolidColor(p.accent),
            textStyle = TextStyle(color = p.text, fontSize = 14.sp, fontFamily = Mono),
            visualTransformation = if (secret) PasswordVisualTransformation() else VisualTransformation.None,
            keyboardOptions = KeyboardOptions(keyboardType = if (secret) KeyboardType.Password else KeyboardType.Ascii,
                                              imeAction = ImeAction.Done, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onDone = { onDone() }), modifier = Modifier.fillMaxWidth())
    }
}

/** A link out: the phone's browser opens it. */
@Composable private fun LinkOut(label: String, url: String) {
    val ctx = LocalContext.current
    Txt("↗ $label", Modifier.clickable {
        runCatching { ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    }.padding(vertical = 5.dp), color = LocalPalette.current.accent)
}

// --- the app ----------------------------------------------------------------------------------

private enum class Tab(val label: String) { DEVICE("device"), FILES("files"), PACKAGES("pkgs"), BOARD("system"), TERMINAL("terminal"), FIRMWARE("firmware"), RUN("run") }

@Composable
fun StudioApp(s: Session, onConnect: (android.hardware.usb.UsbDevice) -> Unit) {
    val palette = if (s.theme == Themes.DEVICE) deviceTheme() ?: Themes.get("tui") else Themes.get(s.theme)
    CompositionLocalProvider(LocalPalette provides palette) {
        val p = LocalPalette.current
        var settings by rememberSaveable { mutableStateOf(false) }
        var tab by rememberSaveable { mutableStateOf(Tab.DEVICE) }
        BackHandler(enabled = settings) { settings = false }

        // The screen stays on while a board is connected, when that is wanted (Settings).
        val view = LocalView.current
        val keepOn = s.keepScreenOn && s.conn == Session.Conn.ON
        DisposableEffect(keepOn) { view.keepScreenOn = keepOn; onDispose { view.keepScreenOn = false } }

        Column(Modifier.fillMaxSize().background(p.bg).systemBarsPadding().imePadding()
            .padding(horizontal = 16.dp, vertical = 10.dp)) {
            TopBar(s, settings) { settings = !settings }
            if (settings) {
                SettingsScreen(s, Modifier.weight(1f))
            } else {
                Busy(s)
                if (s.conn != Session.Conn.ON) {
                    ConnectScreen(s, onConnect, Modifier.weight(1f)) { settings = true }
                } else {
                    Tabs(tab) { tab = it }
                    Box(Modifier.weight(1f)) {
                        when (tab) {
                            Tab.DEVICE -> DeviceScreen(s)
                            Tab.FILES -> FilesScreen(s)
                            Tab.PACKAGES -> PackagesScreen(s)
                            Tab.BOARD -> BoardScreen(s)
                            Tab.TERMINAL -> TerminalScreen(s)
                            Tab.FIRMWARE -> FirmwareScreen(s)
                            Tab.RUN -> RunScreen(s)
                        }
                    }
                }
                StatusLine(s)
            }
        }
        s.sudo?.let { SudoDialog(s, it) }
    }
}

@Composable private fun TopBar(s: Session, settings: Boolean, toggle: () -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.padding(bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Txt("[", bold = true); Txt("rpc", color = p.accent, bold = true); Txt("]", bold = true)
        Spacer(Modifier.width(10.dp))
        val h = s.hello
        val what = when {
            settings -> "── settings"
            s.conn == Session.Conn.ON -> "── " + listOf(s.name, h["board"] ?: "").filter { it.isNotEmpty() }.joinToString(" · ")
            s.conn == Session.Conn.CONNECTING -> "── connecting"
            else -> "── studio for android"
        }
        Txt(what, Modifier.weight(1f), color = p.muted, maxLines = 1)
        if (!settings && SelfUpdate.state == SelfUpdate.State.AVAILABLE) {
            Square(p.accent, modifier = Modifier.padding(end = 8.dp))
        }
        TuiButton(if (settings) "×" else "⚙", onClick = toggle)
    }
}

@Composable private fun Busy(s: Session) {
    val p = LocalPalette.current
    val label = s.busy ?: return
    Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
        val f = s.progress
        if (f != null) Bar(f, "$label  ${(f * 100).toInt()}%")
        else Row(verticalAlignment = Alignment.CenterVertically) {
            Spinner(); Spacer(Modifier.width(8.dp)); Txt("$label...", color = p.warn, size = 13.sp, maxLines = 1)
        }
    }
}

@Composable private fun Tabs(tab: Tab, pick: (Tab) -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (t in Tab.entries) {
            val on = t == tab
            Box(Modifier.border(1.dp, if (on) p.accent else p.line).clickable { pick(t) }.padding(horizontal = 12.dp, vertical = 7.dp),
                contentAlignment = Alignment.Center) {
                Txt(t.label, color = if (on) p.accent else p.muted, size = 12.5.sp, maxLines = 1)
            }
        }
    }
}

@Composable private fun StatusLine(s: Session) {
    val p = LocalPalette.current
    val m = s.message ?: return
    val c = when (m.second) { Session.Kind.OK -> p.ok; Session.Kind.WARN -> p.warn; Session.Kind.ERR -> p.down; else -> p.muted }
    Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.Top) {
        Square(c, modifier = Modifier.padding(top = 6.dp))
        Spacer(Modifier.width(8.dp))
        Txt(m.first, color = if (m.second == Session.Kind.INFO) p.text else c, size = 13.sp, maxLines = 3)
    }
}

// --- not connected ----------------------------------------------------------------------------

@Composable private fun ConnectScreen(s: Session, onConnect: (android.hardware.usb.UsbDevice) -> Unit, modifier: Modifier,
                                      openSettings: () -> Unit) {
    val p = LocalPalette.current
    Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (SelfUpdate.state == SelfUpdate.State.AVAILABLE) {
            LegendBox("update", borderColor = p.accent) {
                Txt("RPC Studio ${SelfUpdate.release?.version} is out.", bold = true)
                Note("You have ${SelfUpdate.installedVersion(LocalContext.current)}. It installs from Settings, checked against its release.")
                Spacer(Modifier.height(8.dp))
                TuiButton("open settings", kind = Kind.PRIMARY, onClick = openSettings)
            }
        }
        LegendBox("boards on usb", right = "${s.boards.size}") {
            if (s.boards.isEmpty()) {
                Txt("No board is plugged in.", bold = true)
                Note("Connect one to the phone's USB-C port (or through an OTG adapter). Android then offers to open this app.")
            }
            for (b in s.boards) {
                Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Square(p.ok, modifier = Modifier.padding(end = 10.dp))
                    Column(Modifier.weight(1f)) {
                        Txt(b.productName ?: "RPCortex board", bold = true, maxLines = 1)
                        Txt(b.deviceName, color = p.muted, size = 12.sp, maxLines = 1)
                    }
                    TuiButton("connect", kind = Kind.GO, enabled = s.conn == Session.Conn.OFF) { onConnect(b) }
                }
            }
            Spacer(Modifier.height(8.dp))
            TuiButton("look again") { s.scan() }
        }
        WifiBox(s)
        AddressBox(s)
        BootselBox(s)
        if (BuildConfig.DEBUG) {
            var addr by remember { mutableStateOf("10.0.2.2:7777") }
            LegendBox("debug: a console relayed over tcp") {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Field(addr, { addr = it }, "host:port", modifier = Modifier.weight(1f))
                    TuiButton("connect", enabled = s.conn == Session.Conn.OFF) {
                        val h = addr.substringBeforeLast(':'); val port = addr.substringAfterLast(':').toIntOrNull() ?: 7777
                        s.connectTcp(h, port)
                    }
                }
            }
        }
        LegendBox("what it does") {
            Note("Files on the board, packages from the RPCortex repository, firmware updates, its health, and a command " +
                 "line, over the USB cable or Wi-Fi. The board stays usable at its own prompt when you disconnect.")
        }
        Spacer(Modifier.height(16.dp))
    }
}

/** Boards paired with this phone: connect over Wi-Fi, change the address, forget. */
@Composable private fun WifiBox(s: Session) {
    val p = LocalPalette.current
    var editing by remember { mutableStateOf<app.novalabs.rpcstudio.link.Paired?>(null) }
    var forgetting by remember { mutableStateOf<app.novalabs.rpcstudio.link.Paired?>(null) }
    LegendBox("over wi-fi", right = "${s.paired.size}") {
        if (s.paired.isEmpty()) {
            Txt("No board is paired.", bold = true)
            Note("Connect a board by USB once, and pair it on its device tab. After that it connects over Wi-Fi when " +
                 "the phone and the board are on the same network: SSH, with a key this phone keeps, to the board " +
                 "whose key was read over the cable.")
        }
        for (b in s.paired) {
            Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Square(p.accent, modifier = Modifier.padding(end = 10.dp))
                    Column(Modifier.weight(1f)) {
                        Txt(b.name, bold = true, maxLines = 1)
                        Txt("${b.user}@${b.host}" + (if (b.port != 22) ":${b.port}" else "") + (if (b.board.isNotEmpty()) " · ${b.board}" else ""),
                            color = p.muted, size = 12.sp, maxLines = 1)
                    }
                    TuiButton("connect", kind = Kind.GO, enabled = s.conn == Session.Conn.OFF) { s.connectWifi(b) }
                }
                Row(Modifier.padding(start = 18.dp, top = 2.dp), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                    Txt("address", Modifier.clickable { editing = b }.padding(vertical = 4.dp), color = p.muted, size = 12.5.sp)
                    Txt("forget", Modifier.clickable { forgetting = b }.padding(vertical = 4.dp), color = p.down, size = 12.5.sp)
                }
            }
        }
    }
    editing?.let { b ->
        var host by remember(b) { mutableStateOf(b.host) }
        Dialog(onDismissRequest = { editing = null }) {
            Box(Modifier.background(p.bg).padding(4.dp)) {
                LegendBox("address of ${b.name}") {
                    Note("Where the board is on this network: 'wifi status' on it shows the address. Pairing again over USB updates it too.")
                    Spacer(Modifier.height(10.dp))
                    Field(host, { host = it }, "10.0.0.20", onDone = { s.setAddress(b, host); editing = null })
                    Spacer(Modifier.height(10.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        TuiButton("save", kind = Kind.GO, enabled = host.isNotBlank()) { s.setAddress(b, host); editing = null }
                        TuiButton("cancel") { editing = null }
                    }
                }
            }
        }
    }
    forgetting?.let { b ->
        Confirm("Forget ${b.name}? To connect over Wi-Fi again it has to be paired again over USB.", yes = "forget", danger = true,
                onYes = { s.forget(b); forgetting = null }, onNo = { forgetting = null })
    }
}

/** Pair a board by its address: a tailnet's 100.x, or any IP or name, and a port. The host key is
 *  read first and checked by the person; only then is the account's password asked for and sent. */
@Composable private fun AddressBox(s: Session) {
    val p = LocalPalette.current
    var host by rememberSaveable { mutableStateOf("") }
    var port by rememberSaveable { mutableStateOf("22") }
    var account by rememberSaveable { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    val a = s.addr
    LegendBox("add by address") {
        when (a) {
            is Session.Addr.Idle, is Session.Addr.Looking -> {
                Note("For a board this phone cannot find by itself: on another network, or on a tailnet (a 100.x address or a " +
                     "name ending .ts.net). The board's SSH server has to be on ('sudo ssh server on').")
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Field(host, { host = it }, "100.64.0.7 or a name", modifier = Modifier.weight(1f),
                          onDone = { s.lookAtAddress(host, port) })
                    Field(port, { port = it.filter(Char::isDigit).take(5) }, "22", modifier = Modifier.width(76.dp))
                }
                Spacer(Modifier.height(8.dp))
                TuiButton("look at the board", kind = Kind.PRIMARY,
                          enabled = host.isNotBlank() && a is Session.Addr.Idle && s.conn == Session.Conn.OFF) { s.lookAtAddress(host, port) }
            }
            is Session.Addr.Seen, is Session.Addr.Pairing -> {
                val seen = if (a is Session.Addr.Seen) a.seen else (a as Session.Addr.Pairing).seen
                val working = a is Session.Addr.Pairing
                Txt("${seen.target.host}:${seen.target.port} answered as an RPCortex board.", bold = true)
                Spacer(Modifier.height(6.dp))
                Txt(seen.fingerprint, color = p.accent, size = 12.5.sp)
                Note("Type 'ssh server fingerprint' on the board. If it shows these same characters, it is the board; " +
                     "if it does not, cancel. The password goes only to a board that shows this key.")
                Spacer(Modifier.height(8.dp))
                Field(account, { account = it }, "account on the board (root, dash...)")
                Spacer(Modifier.height(6.dp))
                Field(password, { password = it }, "its password", secret = true,
                      onDone = { if (!working && account.isNotBlank() && password.isNotEmpty()) { s.pairAtAddress(account, password); password = "" } })
                Note("Used for this one sign in and not kept. From then on the board connects with this phone's key.")
                Spacer(Modifier.height(8.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TuiButton("pair and connect", kind = Kind.GO, enabled = !working && account.isNotBlank() && password.isNotEmpty()) {
                        s.pairAtAddress(account, password); password = ""
                    }
                    TuiButton("cancel", enabled = !working) { password = ""; s.cancelAddress() }
                }
            }
        }
    }
}

// --- settings ---------------------------------------------------------------------------------

@OptIn(ExperimentalLayoutApi::class)
@Composable private fun SettingsScreen(s: Session, modifier: Modifier) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    Column(modifier.fillMaxWidth().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        UpdateBox(s)
        LegendBox("theme") {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                val choices = (deviceTheme()?.let { listOf(Themes.DEVICE to it) } ?: emptyList()) + Themes.all
                for ((id, tk) in choices) {
                    val on = s.theme == id
                    Column(Modifier.width(140.dp).border(1.dp, if (on) p.accent else p.line).clickable { s.chooseTheme(id) }.padding(8.dp)) {
                        Box(Modifier.fillMaxWidth().height(46.dp).background(tk.bg).border(1.dp, tk.line)) {
                            Box(Modifier.padding(start = 7.dp, top = 8.dp).size(26.dp).background(tk.accent))
                            Box(Modifier.padding(start = 28.dp, top = 28.dp).size(8.dp).background(tk.ok))
                            Column(Modifier.padding(start = 42.dp, top = 10.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                                Box(Modifier.width(60.dp).height(4.dp).background(tk.text))
                                Box(Modifier.width(40.dp).height(4.dp).background(tk.line))
                                Box(Modifier.width(26.dp).height(4.dp).background(tk.accent))
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Txt((if (on) "(•) " else "( ) ") + (if (id == Themes.DEVICE) "material you" else id), size = 12.5.sp, maxLines = 1)
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
            Note("The same themes as Orbit and Studio's terminal app.")
        }
        LegendBox("while connected") {
            Check(s.keepScreenOn, "keep the screen on", "while a board is connected, so a long transfer or update is not cut off") {
                s.chooseKeepScreenOn(!s.keepScreenOn)
            }
        }
        LegendBox("about") {
            Txt("RPC Studio ${SelfUpdate.installedVersion(ctx)} for Android", bold = true)
            Note("By Phylax. Talks to boards running RPCortex v2 (Vela II) over the link protocol, the same as `rpc` on a computer.")
            Spacer(Modifier.height(6.dp))
            LinkOut("source and releases", "https://github.com/${SelfUpdate.REPO}")
            LinkOut("RPCortex", "https://rpc.phylaxlabs.app")
            LinkOut("report a problem", "https://github.com/${SelfUpdate.REPO}/issues")
        }
        Spacer(Modifier.height(24.dp))
    }
}

@Composable private fun UpdateBox(s: Session) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val have = SelfUpdate.installedVersion(ctx)
    val rel = SelfUpdate.release
    LaunchedEffect(Unit) { if (SelfUpdate.state == SelfUpdate.State.IDLE) SelfUpdate.check(ctx) }
    LegendBox("updates", borderColor = if (SelfUpdate.state == SelfUpdate.State.AVAILABLE) p.accent else null) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            when (SelfUpdate.state) {
                SelfUpdate.State.CHECKING, SelfUpdate.State.DOWNLOADING, SelfUpdate.State.INSTALLING -> Spinner()
                SelfUpdate.State.AVAILABLE -> Square(p.accent)
                SelfUpdate.State.CURRENT -> Square(p.ok)
                SelfUpdate.State.FAILED -> Square(p.down)
                SelfUpdate.State.IDLE -> Square(p.off, hollow = true)
            }
            Spacer(Modifier.width(10.dp))
            Txt(when (SelfUpdate.state) {
                SelfUpdate.State.IDLE -> "version $have"
                SelfUpdate.State.CHECKING -> "looking for a new version..."
                SelfUpdate.State.CURRENT -> "up to date · $have"
                SelfUpdate.State.AVAILABLE -> "${rel?.version} is out · you have $have"
                SelfUpdate.State.DOWNLOADING -> "downloading ${rel?.version}..."
                SelfUpdate.State.INSTALLING -> "Android is installing ${rel?.version}"
                SelfUpdate.State.FAILED -> "could not update"
            }, bold = true, maxLines = 2)
        }
        if (SelfUpdate.state == SelfUpdate.State.DOWNLOADING) {
            Spacer(Modifier.height(8.dp))
            Bar(SelfUpdate.progress, "${(SelfUpdate.progress * 100).toInt()}% · ${Session.human(rel?.apkSize ?: 0)}")
        }
        if (SelfUpdate.problem.isNotEmpty()) {
            Spacer(Modifier.height(4.dp))
            Txt(SelfUpdate.problem, color = if (SelfUpdate.state == SelfUpdate.State.FAILED) p.down else p.warn, size = 12.5.sp)
        }
        Spacer(Modifier.height(4.dp))
        Note("From this app's GitHub releases. The download is checked against the release's SHA-256 list, and Android asks before it installs.")
        Spacer(Modifier.height(8.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (SelfUpdate.state == SelfUpdate.State.AVAILABLE) {
                if (SelfUpdate.mayInstall(ctx)) TuiButton("update to ${rel?.version}", kind = Kind.GO) { SelfUpdate.install(ctx) }
                else TuiButton("allow installing", kind = Kind.PRIMARY) { SelfUpdate.openInstallSetting(ctx) }
            }
            TuiButton("check now", enabled = SelfUpdate.state != SelfUpdate.State.CHECKING &&
                SelfUpdate.state != SelfUpdate.State.DOWNLOADING && SelfUpdate.state != SelfUpdate.State.INSTALLING) {
                SelfUpdate.check(ctx)
            }
        }
        if (SelfUpdate.state == SelfUpdate.State.AVAILABLE && !SelfUpdate.mayInstall(ctx)) {
            Spacer(Modifier.height(4.dp))
            Note("Android asks once whether RPC Studio may install apps. Allow it, come back, and update.")
        }
        val notes = rel?.notes?.trim().orEmpty()
        if (SelfUpdate.state == SelfUpdate.State.AVAILABLE && notes.isNotEmpty()) {
            Spacer(Modifier.height(8.dp))
            Txt("what's new", color = p.legend, size = 12.5.sp)
            Txt(notes.lines().filter { it.isNotBlank() && !it.startsWith("#") }.take(8).joinToString("\n") { it.trim() },
                color = p.text, size = 12.5.sp, maxLines = 8)
        }
        Spacer(Modifier.height(6.dp))
        Check(s.checkAtStart, "look when the app opens", "at most a quick call to GitHub; nothing is downloaded without you") {
            s.chooseCheckAtStart(!s.checkAtStart)
        }
    }
}

// --- connected --------------------------------------------------------------------------------

@Composable private fun DeviceScreen(s: Session) {
    val p = LocalPalette.current
    LaunchedEffect(Unit) { if (s.status == null) s.refreshStatus() }
    var confirmRestart by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val h = s.hello
        LegendBox("device", right = "connected", borderColor = p.line) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Square(p.ok); Spacer(Modifier.width(10.dp))
                Txt(s.name.ifEmpty { "this board" }, color = p.accent, bold = true, size = 16.sp)
            }
            Spacer(Modifier.height(6.dp))
            Kv("firmware", h["os"] ?: "-")
            Kv("build", h["build"] ?: "-")
            Kv("board", h["board"] ?: "-")
            Kv("account", h["user"] ?: "-")
            Kv("link", (if (s.viaWifi != null) "Wi-Fi (SSH), " else "USB, ") + "protocol ${h["proto"] ?: "1"}" +
                       if (!hasWifi(h)) ", no network of its own" else "")
        }
        if (s.viaWifi == null) PairBox(s)
        LegendBox("health") {
            val st = s.status
            if (st == null) Row { Spinner(); Spacer(Modifier.width(8.dp)); Txt("reading...", color = p.muted, size = 13.sp) } else {
                val m = st.mem
                if (m.totalKb != null && m.freeKb != null)
                    Bar(1f - m.freeKb!!.toFloat() / m.totalKb!!, "memory  ${m.freeKb} of ${m.totalKb} KB free, largest ${m.largestKb ?: "?"} KB")
                Spacer(Modifier.height(8.dp))
                val d = st.df
                if (d.totalKb != null && d.freeKb != null)
                    Bar(1f - d.freeKb!!.toFloat() / d.totalKb!!, "storage ${d.freeKb} of ${d.totalKb} KB free")
                Spacer(Modifier.height(8.dp))
                Kv("uptime", Parse.humanUptime(st.uptime))
            }
            Spacer(Modifier.height(8.dp))
            TuiButton("refresh") { s.refreshStatus() }
        }
        LegendBox("this connection") {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TuiButton("disconnect") { s.disconnect() }
                TuiButton("restart the board", kind = Kind.DANGER) { confirmRestart = true }
            }
            Spacer(Modifier.height(4.dp))
            Note("Disconnecting leaves the board at its own prompt. Restarting ends the connection; plug back in or tap connect.")
        }
        Spacer(Modifier.height(16.dp))
    }
    if (confirmRestart) Confirm("Restart ${s.name.ifEmpty { "the board" }}? Whatever it is running stops.", yes = "restart",
                                danger = true, onYes = { s.reboot(); confirmRestart = false }, onNo = { confirmRestart = false })
}

/** Whether the board has a radio of its own. Not `bridge=1`: since firmware 2.0.747 the
 *  images with Wi-Fi offer the computer's network bridge too, so only the board says it
 *  (a Pico and a Pico 2 have none; older firmware without a board name falls back). */
internal fun hasWifi(h: Map<String, String>): Boolean =
    h["board"]?.let { it !in setOf("pico", "pico2") } ?: (h["bridge"] != "1")

/** On a USB connection: pair this board for Wi-Fi, or say it is paired. */
@Composable private fun PairBox(s: Session) {
    val p = LocalPalette.current
    LaunchedEffect(Unit) { if (s.pairedFingerprint == null) s.readFingerprint() }
    val known = s.isPaired()
    val wifi = hasWifi(s.hello)
    LegendBox("wi-fi") {
        if (!wifi) {
            Note("This board has no Wi-Fi of its own, so it connects over USB only.")
            return@LegendBox
        }
        if (known != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Square(p.ok); Spacer(Modifier.width(10.dp))
                Txt("paired · ${known.user}@${known.host}", bold = true, maxLines = 1)
            }
            Note("It is on the start screen under Wi-Fi. Pair again if its address changed.")
        } else {
            Note("Pair it once, here over the cable, and it connects over Wi-Fi from then on: the board takes this " +
                 "phone's key for ${s.hello["user"] ?: "this account"}, and the phone keeps the board's address and its SSH key. " +
                 "The board needs to be on Wi-Fi, with its SSH server on (pairing turns it on, with sudo).")
        }
        Spacer(Modifier.height(8.dp))
        var forgetting by remember { mutableStateOf(false) }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TuiButton(if (known != null) "pair again" else "pair for wi-fi", kind = if (known != null) Kind.NORMAL else Kind.GO,
                      enabled = s.busy == null) { s.pairWifi() }
            if (known != null) TuiButton("forget", kind = Kind.DANGER, enabled = s.busy == null) { forgetting = true }
        }
        if (forgetting && known != null) Confirm("Forget ${known.name}? This phone's key comes off the board, and it is no longer " +
            "reachable over Wi-Fi until it is paired again.", yes = "forget", danger = true,
            onYes = { s.forget(known); forgetting = false }, onNo = { forgetting = false })
        if (s.hello["build"]?.toIntOrNull()?.let { it < 700 } == true) {
            Spacer(Modifier.height(4.dp))
            Txt("This firmware is too old to be reached over Wi-Fi: v2.0.700 and later run link mode over SSH. " +
                "Update it on the firmware tab first.", color = p.warn, size = 12.5.sp)
        }
    }
}

@Composable private fun FilesScreen(s: Session) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var pending by remember { mutableStateOf<Entry?>(null) }
    var confirm by remember { mutableStateOf<Entry?>(null) }
    var newDir by remember { mutableStateOf<String?>(null) }
    val pickUpload = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri != null) s.upload(uri, displayName(ctx, uri) ?: "upload.bin")
    }
    val pickSave = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/octet-stream")) { uri: Uri? ->
        val e = pending
        if (uri != null && e != null) s.download(e, uri)
        pending = null
    }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TuiButton("..", enabled = s.cwd != "/") { s.up() }
            Txt(s.cwd, Modifier.weight(1f), color = p.accent, maxLines = 1)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TuiButton("send here", kind = Kind.PRIMARY) { pickUpload.launch(arrayOf("*/*")) }
            TuiButton("new folder") { newDir = "" }
            TuiButton("refresh") { s.listDir(s.cwd) }
        }
        newDir?.let { name ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Field(name, { newDir = it }, "folder name", modifier = Modifier.weight(1f),
                      onDone = { if (name.isNotBlank()) s.mkdir(name.trim()); newDir = null })
                TuiButton("make", kind = Kind.GO, enabled = name.isNotBlank()) { s.mkdir(name.trim()); newDir = null }
            }
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().border(1.dp, p.line)) {
            items(s.entries, key = { it.name }) { e ->
                Row(Modifier.fillMaxWidth().clickable { if (e.isDir) s.open(e) }.padding(horizontal = 10.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Txt(if (e.isDir) e.name + "/" else e.name, Modifier.weight(1f), color = if (e.isDir) p.accent else p.text, maxLines = 1)
                    if (!e.isDir) {
                        Txt(Session.human(e.size), color = p.muted, size = 12.sp)
                        Spacer(Modifier.width(10.dp))
                        Txt("save", Modifier.clickable { pending = e; pickSave.launch(e.name) }.padding(4.dp), size = 12.5.sp)
                    }
                    // Not offered for the top-level folders (os, etc, home...): the board refuses
                    // those anyway, and a phone screen is an easy place to tap the wrong line.
                    if (s.cwd != "/") {
                        Spacer(Modifier.width(6.dp))
                        Txt("delete", Modifier.clickable { confirm = e }.padding(4.dp), color = p.down, size = 12.5.sp)
                    }
                }
            }
        }
    }
    confirm?.let { e ->
        Confirm("Delete ${rnormJoin(s.cwd, e.name)} on the board?${if (e.isDir) " Everything in it goes too." else ""} This cannot be undone.",
                yes = "delete", danger = true, onYes = { s.delete(e); confirm = null }, onNo = { confirm = null })
    }
}

private fun rnormJoin(dir: String, name: String) = if (dir == "/") "/$name" else "$dir/$name"

private fun displayName(ctx: android.content.Context, uri: Uri): String? =
    ctx.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
    }

/** What is installed, each with Update and Remove; Install opens the repository or a file. */
@Composable private fun PackagesScreen(s: Session) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var confirm by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }
    val pickFile = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        if (uri != null) s.installFile(uri, displayName(ctx, uri) ?: "package.app")
    }
    val plan = s.pkgPlan
    val upgradable = plan.rows.count { it.state == Packages.State.UPGRADE }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Txt("${s.installed.size} installed" + if (upgradable > 0) " · $upgradable to update" else "", Modifier.weight(1f),
                color = p.muted, size = 12.5.sp)
            TuiButton("refresh") { s.refreshPackages() }
            TuiButton("install...", kind = Kind.PRIMARY, enabled = s.busy == null) { picking = true }
        }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().border(1.dp, p.line)) {
            if (plan.rows.isEmpty()) item {
                Box(Modifier.padding(10.dp)) { Note("Nothing is installed yet. Install adds a package from the repository, or a file.") }
            }
            items(plan.rows, key = { it.name }) { r ->
                Column(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 9.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Square(when (r.state) { Packages.State.UPGRADE -> p.accent; Packages.State.WAITS -> p.warn; else -> p.ok })
                        Spacer(Modifier.width(10.dp))
                        Txt(r.name, Modifier.weight(1f), bold = true, maxLines = 1)
                        if (r.state == Packages.State.UPGRADE) {
                            r.entry?.let { e -> TuiButton("update", kind = Kind.GO, enabled = s.busy == null) { s.install(e, "updating") } }
                            Spacer(Modifier.width(8.dp))
                        }
                        TuiButton("remove", kind = Kind.DANGER, enabled = s.busy == null) { confirm = r.name }
                    }
                    val e = r.entry
                    Txt("installed ${r.installed}" + when (r.state) {
                        Packages.State.UPGRADE -> " · ${e?.ver} is out"
                        Packages.State.WAITS -> " · ${e?.ver} waits: ${r.compat?.tag}"
                        Packages.State.CURRENT -> " · up to date"
                        Packages.State.NEWER -> " · newer than the repository"
                        Packages.State.ELSEWHERE -> " · not built for this board"
                        Packages.State.UNLISTED -> " · not in the repository"
                        else -> ""
                    }, color = if (r.state == Packages.State.WAITS) p.warn else p.muted, size = 12.sp)
                    if (r.state == Packages.State.WAITS) r.compat?.let { Txt(it.why, color = p.muted, size = 12.sp, maxLines = 4) }
                    r.replacedBy?.let { Txt("${it.name} replaces this one.", color = p.muted, size = 12.sp) }
                    e?.desc?.takeIf { it.isNotBlank() && r.state != Packages.State.WAITS }?.let { Txt(it, color = p.muted, size = 12.sp, maxLines = 2) }
                }
            }
        }
    }
    if (picking) InstallPicker(s, onFile = { picking = false; pickFile.launch(arrayOf("*/*")) }, onDone = { picking = false })
    confirm?.let { n ->
        Confirm("Remove $n from the board? (sudo)", yes = "remove", danger = true,
                onYes = { s.remove(n); confirm = null }, onNo = { confirm = null })
    }
}

/** The repository, searchable, each package with whether this board can run it and, if not, why
 *  (greyed out); or a file from the phone. */
@Composable private fun InstallPicker(s: Session, onFile: () -> Unit, onDone: () -> Unit) {
    val p = LocalPalette.current
    var q by remember { mutableStateOf("") }
    val plan = s.pkgPlan
    val shown = plan.available.filter { r ->
        q.isBlank() || (r.name + " " + (r.entry?.desc ?: "")).lowercase().contains(q.trim().lowercase())
    }.sortedWith(compareByDescending<Packages.Row> { it.compat?.ok == true }.thenBy { it.name.lowercase() })
    Dialog(onDismissRequest = onDone) {
        Column(Modifier.fillMaxWidth().height(560.dp).border(1.dp, p.lineHi).background(p.bg).padding(12.dp),
               verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Txt("install", Modifier.weight(1f), color = p.accent, bold = true)
                TuiButton("a file...", onClick = onFile)
                TuiButton("close", onClick = onDone)
            }
            Field(q, { q = it }, "search the repository")
            Note(if (s.repo.isEmpty()) s.repoState else "${plan.available.size} not installed yet, of ${s.repo.size} in the repository." +
                 if (s.pkgHost?.features == null) " This board did not list its features, so what packages need of them is checked by the board." else "")
            LazyColumn(Modifier.weight(1f).fillMaxWidth().border(1.dp, p.line)) {
                if (s.repo.isNotEmpty() && shown.isEmpty()) item {
                    Box(Modifier.padding(10.dp)) { Note(if (q.isBlank()) "Everything in the repository is installed." else "Nothing matches.") }
                }
                items(shown, key = { it.name }) { r ->
                    val c = r.compat
                    val ok = c?.ok == true
                    Column(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Txt(r.name + "  " + (r.entry?.ver ?: ""), color = if (ok) p.text else p.off, bold = ok, maxLines = 1)
                                r.entry?.desc?.takeIf { it.isNotBlank() }?.let { Txt(it, color = if (ok) p.muted else p.off, size = 12.sp, maxLines = 2) }
                            }
                            if (ok) TuiButton("install", kind = Kind.PRIMARY, enabled = s.busy == null) { r.entry?.let { s.install(it) }; onDone() }
                        }
                        if (!ok && c != null) Txt(c.why, color = p.warn, size = 12.sp, maxLines = 4)
                        r.entry?.replaces?.takeIf { it.isNotBlank() }?.let {
                            Txt("Replaces " + it.split(Regex("[ ,]+")).filter { w -> w.isNotEmpty() }.joinToString(", ") + " if installed.",
                                color = p.muted, size = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable private fun FirmwareScreen(s: Session) {
    val p = LocalPalette.current
    var confirm by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) { if (s.latest == null) s.checkFirmware() }
    val rel = s.latest
    val running = s.runningComparable
    val cmp = if (rel != null && running.isNotEmpty()) Parse.versionCmp(rel.ver, running) else 0
    val oldScheme = Regex("^v?\\d+\\.\\d+-").containsMatchIn(s.hello["os"] ?: "")
    val update = cmp > 0 || oldScheme
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        LegendBox("firmware", borderColor = if (update && rel != null) p.accent else null) {
            Kv("running", s.hello["os"] ?: "-")
            Kv("board", s.hello["board"] ?: "-")
            Kv("latest", rel?.name ?: "checking...")
            Kv("state", when {
                rel == null -> "-"
                oldScheme -> "update (needs --force once)"
                cmp > 0 -> "update available"
                cmp == 0 -> "up to date"
                else -> "newer than the latest release"
            }, if (rel != null && update) p.accent else p.text)
            rel?.let { Kv("size", Session.human(it.size)) }
        }
        LegendBox("over the air") {
            Note(if (!hasWifi(s.hello))
                  "This image has no Wi-Fi of its own. Updating it over the air needs the computer tool for now " +
                  "(it lends the board its connection)."
              else "The board downloads the release over its own Wi-Fi, checks it, writes it and restarts. Its files " +
                   "and settings are kept. It needs to be on a network.")
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TuiButton(if (update) "update over the air" else "reinstall over the air", kind = if (update) Kind.GO else Kind.NORMAL,
                    enabled = rel != null && hasWifi(s.hello)) { confirm = true }
                TuiButton("check again") { s.checkFirmware() }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
    if (confirm) Confirm("Install ${rel?.name ?: "the latest release"} on the board? It restarts when done; files and settings are kept. (sudo)",
                         yes = "update", onYes = { s.updateOverTheAir(oldScheme); confirm = false }, onNo = { confirm = false })
}

@Composable private fun RunScreen(s: Session) {
    val p = LocalPalette.current
    var line by remember { mutableStateOf("") }
    val list = rememberLazyListState()
    LaunchedEffect(s.runLog.size) { if (s.runLog.isNotEmpty()) list.animateScrollToItem(s.runLog.size - 1) }
    Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        LazyColumn(Modifier.weight(1f).fillMaxWidth().border(1.dp, p.line).padding(8.dp), state = list) {
            if (s.runLog.isEmpty()) item {
                Note("A command here runs on the board as at its prompt, and its output comes back. Interactive programs " +
                     "(editors, the Phylax D1 GUI) need a terminal: use the board's own console or SSH.")
            }
            items(s.runLog.size) { i ->
                val t = s.runLog[i]
                Txt(t, color = when { t.startsWith("> ") -> p.accent; t.startsWith("[rc 0]") -> p.ok; t.startsWith("[") -> p.warn; else -> p.text },
                    size = 13.sp)
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Field(line, { line = it }, "a command", modifier = Modifier.weight(1f), onDone = { s.run(line); line = "" })
            TuiButton("run", kind = Kind.GO, enabled = line.isNotBlank() && s.busy == null) { s.run(line); line = "" }
        }
    }
}

// --- dialogs ------------------------------------------------------------------------------------

@Composable internal fun Confirm(text: String, yes: String, danger: Boolean = false, onYes: () -> Unit, onNo: () -> Unit) {
    val p = LocalPalette.current
    Dialog(onDismissRequest = onNo) {
        Column(Modifier.border(1.dp, if (danger) p.down else p.lineHi).background(p.bg).padding(16.dp),
               verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Txt(text)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TuiButton(yes, kind = if (danger) Kind.DANGER_GO else Kind.GO, onClick = onYes)
                TuiButton("cancel", onClick = onNo)
            }
        }
    }
}

@Composable private fun SudoDialog(s: Session, ask: Session.SudoAsk) {
    val p = LocalPalette.current
    var pw by remember(ask) { mutableStateOf("") }
    Dialog(onDismissRequest = { s.answerSudo(null) }) {
        Box(Modifier.background(p.bg).padding(4.dp)) {
            LegendBox("sudo", borderColor = p.accent) {
                Txt(if (ask.attempt > 0) "That password was refused. Password for ${ask.who} (${ask.attempt + 1} of 3)"
                    else "The board asks for ${ask.who}'s password before it changes the system.")
                Spacer(Modifier.height(10.dp))
                Field(pw, { pw = it }, "password", secret = true, onDone = { s.answerSudo(pw) })
                Spacer(Modifier.height(6.dp))
                Note("It goes to the board and is not kept here.")
                Spacer(Modifier.height(10.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TuiButton("ok", kind = Kind.GO, enabled = pw.isNotEmpty()) { s.answerSudo(pw) }
                    TuiButton("cancel") { s.answerSudo(null) }
                }
            }
        }
    }
}

/** A board in BOOTSEL (no RPCortex on it, or plugged in while holding the button): write a .uf2 to it. */
@Composable private fun BootselBox(s: Session) {
    val p = LocalPalette.current
    var chosen by remember { mutableStateOf<Pair<android.hardware.usb.UsbDevice, Uri>?>(null) }
    var forBoard by remember { mutableStateOf<android.hardware.usb.UsbDevice?>(null) }
    val pick = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
        val b = forBoard; if (uri != null && b != null) chosen = b to uri
    }
    LegendBox("boards in bootsel", right = "${s.bootsel.size}") {
        if (s.bootsel.isEmpty()) Note("A board plugged in while its BOOTSEL button is held, or with no RPCortex on it, shows up here, and a " +
            "firmware image (.uf2) from the phone can be written to it. This is how a blank Pico gets RPCortex.")
        for (b in s.bootsel) {
            Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                Square(p.warn, modifier = Modifier.padding(end = 10.dp))
                Column(Modifier.weight(1f)) {
                    Txt(if (b.productId == UsbPicoboot.PID_RP2350) "RP2350 in BOOTSEL" else "RP2040 in BOOTSEL", bold = true, maxLines = 1)
                    Txt(b.deviceName, color = p.muted, size = 12.sp, maxLines = 1)
                }
                TuiButton("write a .uf2", kind = Kind.GO, enabled = s.busy == null) { forBoard = b; pick.launch(arrayOf("*/*")) }
            }
        }
        if (s.bootsel.isNotEmpty()) Note("The image must be for this chip; it is checked before anything is erased. Only the image's own " +
            "range is written, read back and compared, and the board restarts into it. Files on the board are kept.")
    }
    chosen?.let { (b, uri) ->
        Confirm("Write ${displayName(LocalContext.current, uri) ?: "this file"} to the board in BOOTSEL? Its firmware is replaced; files are kept.",
            yes = "write", danger = true, onYes = { s.flashBootsel(b, uri); chosen = null }, onNo = { chosen = null })
    }
}
