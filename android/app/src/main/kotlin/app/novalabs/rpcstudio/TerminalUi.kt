package app.novalabs.rpcstudio

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEvent
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isCtrlPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.key.utf16CodePoint
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextMeasurer
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.drawText
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.novalabs.rpcstudio.term.Keys
import app.novalabs.rpcstudio.term.Terminal
import app.novalabs.rpcstudio.term.TerminalSession
import androidx.compose.ui.input.key.Key as K

/**
 * A terminal on the board: a full xterm screen (scrollback, the alternate screen, colours, mouse
 * reports) on the phone, with a key bar for what a phone keyboard lacks. DEVICE-UNCONFIRMED on a
 * phone: the emulator, the key bytes and the SSH shell are tested on the JVM (TerminalTest,
 * TerminalRecordingsTest, KeysTest, TerminalSessionTest); the drawing, the touch gestures and the
 * soft keyboard path are not, because they need a screen.
 */
@Composable internal fun TerminalScreen(s: Session) {
    val t = s.terminal
    if (t == null) {
        Column(Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            LegendBox("terminal") {
                Note(if (s.viaWifi != null)
                    "A shell on the board over SSH, beside this connection. The board serves two sessions at a time."
                else
                    "The board's own console. Link mode (files, packages, settings) is left while the terminal is open " +
                    "and comes back when it is closed; a program still running there is ended by Ctrl+C then.")
            }
            OpenButton(s)
        }
        return
    }
    TerminalView(s, t)
}

@Composable private fun OpenButton(s: Session) {
    // The size is measured from the room the terminal will have, so the button sits in a box that has it.
    val mono = TextStyle(fontFamily = Mono, fontSize = 13.sp)
    val measure = rememberTextMeasurer()
    val cell = remember { measure.measure("M", mono).size }
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val cols = (constraints.maxWidth / cell.width.coerceAtLeast(1)).coerceIn(20, 200)
        TuiButton("open the terminal", kind = Kind.GO, enabled = s.busy == null) { s.openTerminal(cols, 24) }
    }
}

private val ansi16 = intArrayOf(
    0x000000, 0xcd3131, 0x0dbc79, 0xe5e510, 0x2472c8, 0xbc3fbc, 0x11a8cd, 0xe5e5e5,
    0x666666, 0xf14c4c, 0x23d18b, 0xf5f543, 0x3b8eea, 0xd670d6, 0x29b8db, 0xffffff)

private fun paletteColor(c: Int, default: Color): Color = when {
    c == Terminal.DEFAULT -> default
    c and Terminal.TRUECOLOR != 0 -> Color(0xFF000000.toInt() or (c and 0xFFFFFF))
    c < 16 -> Color(0xFF000000.toInt() or ansi16[c])
    c < 232 -> { val i = c - 16; fun v(x: Int) = if (x == 0) 0 else 55 + x * 40
        Color(0xFF000000.toInt() or (v(i / 36) shl 16) or (v(i / 6 % 6) shl 8) or v(i % 6)) }
    else -> { val g = 8 + (c - 232) * 10; Color(0xFF000000.toInt() or (g shl 16) or (g shl 8) or g) }
}

@Composable private fun TerminalView(s: Session, t: TerminalSession) {
    val p = LocalPalette.current
    val measure = rememberTextMeasurer()
    val style = remember { TextStyle(fontFamily = Mono, fontSize = 13.sp, lineHeight = 17.sp) }
    val cell = remember(style) { measure.measure("M", style).size }
    val focus = remember { FocusRequester() }
    val keyboard = LocalSoftwareKeyboardController.current
    val clipboard = LocalClipboardManager.current
    var ctrl by remember { mutableStateOf(false) }
    var alt by remember { mutableStateOf(false) }
    var back by remember { mutableIntStateOf(0) }            // rows scrolled back into the history
    var field by remember { mutableStateOf(TextFieldValue(SENTINEL, androidx.compose.ui.text.TextRange(SENTINEL.length))) }
    @Suppress("UNUSED_VARIABLE") val tick = s.terminalTick   // redraw when the screen changed
    LaunchedEffect(Unit) { focus.requestFocus(); keyboard?.show() }

    fun mods() = (if (ctrl) Keys.CTRL else 0) or (if (alt) Keys.ALT else 0)
    fun used() { ctrl = false; alt = false }
    fun typed(cp: Int) { back = 0; t.sendChar(cp, mods()); used() }
    fun key(k: Keys.Key) { back = 0; t.sendKey(k, mods()); used() }

    Column(Modifier.fillMaxSize()) {
        BoxWithConstraints(Modifier.weight(1f).fillMaxWidth().background(p.bg).border(1.dp, p.line)) {
            val w = constraints.maxWidth; val h = constraints.maxHeight
            val cols = (w / cell.width.coerceAtLeast(1)).coerceAtLeast(20)
            val rows = (h / cell.height.coerceAtLeast(1)).coerceAtLeast(5)
            LaunchedEffect(cols, rows) { t.resize(cols, rows) }

            Canvas(Modifier.fillMaxSize()
                .pointerInput(Unit) { detectTapGestures { focus.requestFocus(); keyboard?.show() } }
                .pointerInput(t) {
                    var carry = 0f
                    detectVerticalDragGestures(onDragStart = { carry = 0f }) { _, dy ->
                        carry += dy
                        val step = cell.height.toFloat()
                        while (kotlin.math.abs(carry) >= step) {
                            val up = carry > 0                                  // a drag down shows older rows
                            carry -= if (up) step else -step
                            val tm = t.term
                            val (mouse, alt1) = synchronized(tm) { tm.mouseMode to tm.altScreen }
                            when {
                                mouse != 0 -> synchronized(tm) { tm.mouseReport(if (up) 64 else 65, 1, 1, true) }?.let { t.send(it) }
                                alt1 -> t.sendKey(if (up) Keys.Key.UP else Keys.Key.DOWN)
                                else -> back = (back + (if (up) 1 else -1)).coerceIn(0, synchronized(tm) { tm.scrollbackSize })
                            }
                        }
                    }
                }) {
                val tm = t.term
                synchronized(tm) {
                    val cw = cell.width.toFloat(); val chh = cell.height.toFloat()
                    val total = tm.scrollbackSize
                    val first = (total - back).coerceAtLeast(0)         // index into history + screen
                    for (r in 0 until tm.rows) {
                        val idx = first + r
                        val line = if (idx < total) tm.history(idx) else if (idx - total < tm.rows) tm.row(idx - total) else null
                        if (line != null) drawLine(measure, style, line, r * chh, cw, chh, p.text, p.bg)
                    }
                    if (tm.cursorVisible && back == 0 && !t.ended.let { it != null }) {
                        drawRect(p.accent.copy(alpha = 0.55f), Offset(tm.cx * cw, tm.cy * chh), Size(cw, chh))
                    }
                }
            }
            if (back > 0) Box(Modifier.align(Alignment.TopEnd).padding(6.dp).background(p.raise).clickable { back = 0 }.padding(horizontal = 8.dp, vertical = 3.dp)) {
                Txt("history, tap for the end", color = p.muted, size = 11.sp)
            }
            // The keyboard's receiver: a field nobody sees. Its text is kept at two sentinels so that a
            // backspace (which an empty field never reports) is a change in length.
            BasicTextField(
                value = field,
                onValueChange = { nv ->
                    val text = nv.text
                    if (text.length < SENTINEL.length) { repeat(SENTINEL.length - text.length) { key(Keys.Key.BACKSPACE) } }
                    else if (text.length > SENTINEL.length && text.startsWith(SENTINEL)) {
                        val add = text.substring(SENTINEL.length)
                        var i = 0
                        while (i < add.length) {
                            val cp = add.codePointAt(i); i += Character.charCount(cp)
                            if (cp == '\n'.code) key(Keys.Key.ENTER) else typed(cp)
                        }
                    }
                    field = TextFieldValue(SENTINEL, androidx.compose.ui.text.TextRange(SENTINEL.length))
                },
                modifier = Modifier.size(1.dp).focusRequester(focus)
                    .onPreviewKeyEvent { e -> hardwareKey(e, t) { back = 0 } },
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password, imeAction = ImeAction.None),
                textStyle = TextStyle(color = Color.Transparent),
            )
        }
        val ended = s.terminalEnded
        if (ended != null) Note("$ended This terminal is finished; close it to go back.")
        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(5.dp)) {
            KeyCap("esc") { key(Keys.Key.ESC) }
            KeyCap("tab") { key(Keys.Key.TAB) }
            KeyCap("ctrl", on = ctrl) { ctrl = !ctrl }
            KeyCap("alt", on = alt) { alt = !alt }
            KeyCap("←") { key(Keys.Key.LEFT) }
            KeyCap("↓") { key(Keys.Key.DOWN) }
            KeyCap("↑") { key(Keys.Key.UP) }
            KeyCap("→") { key(Keys.Key.RIGHT) }
            KeyCap("home") { key(Keys.Key.HOME) }
            KeyCap("end") { key(Keys.Key.END) }
            KeyCap("pgup") { key(Keys.Key.PAGE_UP) }
            KeyCap("pgdn") { key(Keys.Key.PAGE_DOWN) }
            for (c in listOf('|', '~', '/', '-', '_')) KeyCap(c.toString()) { typed(c.code) }
            KeyCap("paste") { clipboard.getText()?.text?.let { back = 0; t.paste(it) } }
            KeyCap("keyboard") { focus.requestFocus(); keyboard?.show() }
        }
        Row(Modifier.fillMaxWidth().padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TuiButton("close the terminal", kind = Kind.DANGER, enabled = s.busy == null) { s.closeTerminal() }
        }
    }
}

private const val SENTINEL = "​​"

@Composable private fun KeyCap(label: String, on: Boolean = false, onClick: () -> Unit) {
    val p = LocalPalette.current
    Box(Modifier.border(1.dp, if (on) p.accent else p.line).background(if (on) p.raise else p.bg)
        .clickable(onClick = onClick).padding(horizontal = 11.dp, vertical = 9.dp), contentAlignment = Alignment.Center) {
        Txt(label, color = if (on) p.accent else p.text, size = 13.sp, maxLines = 1)
    }
}

/** A hardware keyboard's keys that the text field would not give as text. True when it was used. */
private fun hardwareKey(e: KeyEvent, t: TerminalSession, scrolled: () -> Unit): Boolean {
    if (e.type != KeyEventType.KeyDown) return false
    var m = (if (e.isShiftPressed) Keys.SHIFT else 0) or (if (e.isAltPressed) Keys.ALT else 0) or (if (e.isCtrlPressed) Keys.CTRL else 0)
    val k = when (e.key) {
        K.DirectionUp -> Keys.Key.UP; K.DirectionDown -> Keys.Key.DOWN
        K.DirectionLeft -> Keys.Key.LEFT; K.DirectionRight -> Keys.Key.RIGHT
        K.MoveHome -> Keys.Key.HOME; K.MoveEnd -> Keys.Key.END
        K.PageUp -> Keys.Key.PAGE_UP; K.PageDown -> Keys.Key.PAGE_DOWN
        K.Insert -> Keys.Key.INSERT; K.Delete -> Keys.Key.DELETE
        K.Tab -> Keys.Key.TAB; K.Escape -> Keys.Key.ESC
        K.Enter, K.NumPadEnter -> Keys.Key.ENTER; K.Backspace -> Keys.Key.BACKSPACE
        else -> null
    }
    if (k != null) { scrolled(); t.sendKey(k, m); return true }
    val f = when (e.key) {
        K.F1 -> 1; K.F2 -> 2; K.F3 -> 3; K.F4 -> 4; K.F5 -> 5; K.F6 -> 6
        K.F7 -> 7; K.F8 -> 8; K.F9 -> 9; K.F10 -> 10; K.F11 -> 11; K.F12 -> 12; else -> 0
    }
    if (f != 0) { scrolled(); t.send(Keys.function(f, m)); return true }
    // Ctrl or Alt with a character: the field would type the plain letter
    if (m and (Keys.CTRL or Keys.ALT) != 0) {
        val cp = e.utf16CodePoint
        if (cp > 0) { scrolled(); t.sendChar(cp, m and (Keys.CTRL or Keys.ALT)); return true }
    }
    return false
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawLine(
    measure: TextMeasurer, style: TextStyle, line: Terminal.Line, y: Float, cw: Float, ch: Float, fgDefault: Color, bgDefault: Color,
) {
    var x = 0
    while (x < line.cols) {
        // a run of cells with the same colours and attributes, as plain ASCII, is drawn as one string
        if (line.cp[x] == 0) { x++; continue }                  // the second half of a wide character
        val at = line.at[x]; val fg = line.fg[x]; val bg = line.bg[x]
        var e = x
        val sb = StringBuilder()
        while (e < line.cols && line.at[e] == at && line.fg[e] == fg && line.bg[e] == bg) {
            val cp = line.cp[e]
            if (cp in 0x20..0x7e) { sb.append(cp.toChar()); e++ }
            else { if (e == x) { sb.appendCodePoint(cp); e++ }; break }      // anything else is a run of its own
        }
        val rev = at and Terminal.REVERSE != 0
        var f = paletteColor(fg, fgDefault); var b = paletteColor(bg, bgDefault)
        if (at and Terminal.BOLD != 0 && fg in 0..7) f = paletteColor(fg + 8, fgDefault)
        if (rev) { val tmp = f; f = if (bg == Terminal.DEFAULT) bgDefault else b; b = tmp }
        if (at and Terminal.DIM != 0) f = f.copy(alpha = 0.6f)
        if (b != bgDefault || rev) drawRect(b, Offset(x * cw, y), Size((e - x) * cw, ch))
        if (at and Terminal.INVISIBLE == 0) {
            val str = sb.toString()
            if (str.isNotBlank() || at and Terminal.UNDERLINE != 0) {
                drawText(measure, AnnotatedString(str), Offset(x * cw, y), style.copy(
                    color = f,
                    fontWeight = if (at and Terminal.BOLD != 0) FontWeight.Bold else FontWeight.Normal,
                    fontStyle = if (at and Terminal.ITALIC != 0) FontStyle.Italic else FontStyle.Normal,
                    textDecoration = when {
                        at and Terminal.UNDERLINE != 0 && at and Terminal.STRIKE != 0 -> TextDecoration.combine(listOf(TextDecoration.Underline, TextDecoration.LineThrough))
                        at and Terminal.UNDERLINE != 0 -> TextDecoration.Underline
                        at and Terminal.STRIKE != 0 -> TextDecoration.LineThrough
                        else -> null
                    }))
            }
        }
        x = e
    }
}
