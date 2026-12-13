package app.novalabs.rpcstudio.term

/**
 * A terminal emulator for what the board and a shell on it print: VT100 with the xterm additions
 * that full-screen programs use (the alternate screen, scroll regions, 16/256/true colour, mouse
 * reports, bracketed paste, the DEC line-drawing set). Plain Kotlin with no Android in it, so it is
 * tested on the JVM against the firmware's own virtual terminal cases (os/host/vterm_test.cpp) and
 * against the pyte emulator on recorded byte streams (see TerminalTest and its fixtures).
 *
 * A library was looked for first. ConnectBot's termlib (Apache 2.0) is the one with a licence this
 * repository can bundle and an Android build, but its published build needs Kotlin 2.4 and a 2026
 * Compose BOM (this app builds with Kotlin 2.1 and the 2024.12 BOM) and wraps a native libvterm, so
 * it can be neither run nor tested on the JVM, which is where the emulator is proven against
 * recordings. JediTerm is dual LGPL and Apache and is not hosted on Maven Central. The code here
 * is the part that has to be right (what a byte stream does to a grid of cells), kept small.
 *
 * Not thread safe: one thread feeds it, and a reader takes [snapshot]s or locks on it.
 */
class Terminal(cols: Int = 80, rows: Int = 24, private val scrollbackMax: Int = 2000) {
    companion object {
        const val DEFAULT = -1                 // a colour: the terminal's own foreground or background
        const val TRUECOLOR = 0x01000000       // a colour with this bit holds 0xRRGGBB below it

        const val BOLD = 1; const val DIM = 2; const val ITALIC = 4; const val UNDERLINE = 8
        const val BLINK = 16; const val REVERSE = 32; const val INVISIBLE = 64; const val STRIKE = 128

        // The DEC special graphics set (ESC ( 0), 0x5f to 0x7e.
        private const val GRAPHICS = " ◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·"
    }

    /** One row of cells. A wide character holds its code point in the first cell and 0 in the next. */
    class Line(val cols: Int) {
        val cp = IntArray(cols) { ' '.code }
        val fg = IntArray(cols) { DEFAULT }
        val bg = IntArray(cols) { DEFAULT }
        val at = IntArray(cols)
        var wrapped = false                    // continues on the next row (for copying text)
        fun copy(): Line = Line(cols).also {
            cp.copyInto(it.cp); fg.copyInto(it.fg); bg.copyInto(it.bg); at.copyInto(it.at); it.wrapped = wrapped
        }
        fun text(): String {
            val sb = StringBuilder()
            for (x in 0 until cols) if (cp[x] != 0) sb.appendCodePoint(cp[x])
            return sb.toString().trimEnd()
        }
        fun fit(n: Int): Line {
            val l = Line(n)
            val m = minOf(n, cols)
            cp.copyInto(l.cp, 0, 0, m); fg.copyInto(l.fg, 0, 0, m); bg.copyInto(l.bg, 0, 0, m); at.copyInto(l.at, 0, 0, m)
            return l
        }
    }

    var cols = cols.coerceAtLeast(1); private set
    var rows = rows.coerceAtLeast(1); private set

    // --- screens ---------------------------------------------------------------------------------
    private var main = MutableList(this.rows) { Line(this.cols) }
    private var alt = MutableList(this.rows) { Line(this.cols) }
    private var grid = main
    var altScreen = false; private set
    private val scrollback = ArrayDeque<Line>()
    val scrollbackSize: Int get() = scrollback.size

    // --- cursor and pen --------------------------------------------------------------------------
    var cx = 0; private set
    var cy = 0; private set
    private var wrapPending = false
    private var fg = DEFAULT; private var bg = DEFAULT; private var at = 0
    private var top = 0; private var bot = this.rows - 1
    private var savedX = 0; private var savedY = 0; private var savedFg = DEFAULT; private var savedBg = DEFAULT
    private var savedAt = 0; private var savedOrigin = false; private var savedG0 = 'B'; private var savedG1 = 'B'; private var savedShift = false
    private var tabs = BooleanArray(this.cols).also { for (i in 8 until it.size step 8) it[i] = true }

    // --- modes the program sets and the screen or the keys have to follow --------------------------
    var cursorVisible = true; private set
    var appCursorKeys = false; private set
    var appKeypad = false; private set
    var bracketedPaste = false; private set
    var mouseMode = 0; private set             // 0 off, 1000 clicks, 1002 drag, 1003 any motion
    var mouseSgr = false; private set
    var focusEvents = false; private set
    private var originMode = false
    private var autowrap = true
    private var insertMode = false
    private var newlineMode = false
    private var g0 = 'B'; private var g1 = 'B'; private var shifted = false

    /** What the terminal says back to the program: cursor reports, device attributes. */
    var onReply: ((ByteArray) -> Unit)? = null
    /** The window title the program set (OSC 0 and 2). */
    var onTitle: ((String) -> Unit)? = null
    /** A line left the top of the screen into the scrollback. */
    var onScrolled: (() -> Unit)? = null
    var title = ""; private set

    // --- the parser ------------------------------------------------------------------------------
    private enum class St { GROUND, ESC, ESC_INT, CSI, OSC, STR, STR_ESC, OSC_ESC }
    private var st = St.GROUND
    private val params = IntArray(32); private var np = 0; private var haveParam = false
    private var priv = 0.toChar(); private var inter = 0.toChar()
    private val osc = StringBuilder()
    private var u8need = 0; private var u8cp = 0
    private var colonSub = false
    private val sub = ArrayList<Int>()      // a colon-separated parameter's parts (38:2::r:g:b)
    private var lastChar = 0

    fun feed(data: ByteArray, off: Int = 0, len: Int = data.size - off) {
        for (i in off until off + len) byte(data[i].toInt() and 0xff)
    }

    fun feed(text: String) = feed(text.toByteArray(Charsets.UTF_8))

    private fun reply(s: String) { onReply?.invoke(s.toByteArray(Charsets.US_ASCII)) }

    private fun byte(b: Int) {
        // UTF-8 continuation: only in the ground state's text, and any other byte ends a broken one.
        if (st == St.GROUND || st == St.STR || st == St.OSC) {
            if (u8need > 0) {
                if (b and 0xC0 == 0x80) {
                    u8cp = (u8cp shl 6) or (b and 0x3f)
                    if (--u8need == 0) put(u8cp)
                    return
                }
                u8need = 0; put(0xFFFD)
            }
            if (b >= 0xC2 && st == St.GROUND) {
                when {
                    b < 0xE0 -> { u8need = 1; u8cp = b and 0x1f }
                    b < 0xF0 -> { u8need = 2; u8cp = b and 0x0f }
                    b < 0xF5 -> { u8need = 3; u8cp = b and 0x07 }
                    else -> put(0xFFFD)
                }
                return
            }
            if (b >= 0x80 && st == St.GROUND) { put(0xFFFD); return }
        }
        // C0 controls act wherever they arrive, except inside a string, where only BEL, CAN, SUB and ESC matter
        if (b == 0x18 || b == 0x1a) { st = St.GROUND; return }
        if (b == 0x1b) {
            st = when (st) { St.OSC -> St.OSC_ESC; St.STR -> St.STR_ESC; else -> { inter = 0.toChar(); St.ESC } }
            return
        }
        when (st) {
            St.GROUND -> if (b < 0x20 || b == 0x7f) control(b) else put(b)
            St.ESC -> escape(b)
            St.ESC_INT -> { if (b in 0x30..0x7e) escIntermediate(b) else if (b < 0x20) control(b) }
            St.CSI -> csiByte(b)
            St.OSC -> if (b == 0x07) { endOsc(); st = St.GROUND } else if (b >= 0x20) osc.append(b.toChar())
            St.OSC_ESC -> { if (b == '\\'.code) endOsc() else if (b == '['.code) { st = St.CSI; resetCsi(); return }; st = St.GROUND }
            St.STR -> if (b == 0x07) st = St.GROUND
            St.STR_ESC -> { st = if (b == '\\'.code) St.GROUND else St.STR }
        }
    }

    private fun control(b: Int) {
        when (b) {
            0x07 -> {}                                              // bell
            0x08 -> { if (wrapPending) wrapPending = false else if (cx > 0) cx-- }
            0x09 -> { wrapPending = false; cx = nextTab(cx) }
            0x0a, 0x0b, 0x0c -> { if (newlineMode) cx = 0; lineFeed() }
            0x0d -> { cx = 0; wrapPending = false }
            0x0e -> shifted = true                                  // SO: G1
            0x0f -> shifted = false                                 // SI: G0
        }
    }

    private fun nextTab(x: Int): Int { var i = x + 1; while (i < cols - 1 && !tabs[i]) i++; return minOf(i, cols - 1) }
    private fun prevTab(x: Int): Int { var i = x - 1; while (i > 0 && !tabs[i]) i--; return maxOf(i, 0) }

    private fun escape(b: Int) {
        when (b.toChar()) {
            '[' -> { st = St.CSI; resetCsi() }
            ']' -> { st = St.OSC; osc.setLength(0) }
            'P', 'X', '^', '_' -> st = St.STR
            '(', ')', '*', '+', '#', '%', ' ' -> { inter = b.toChar(); st = St.ESC_INT }
            '7' -> { saveCursor(); st = St.GROUND }
            '8' -> { restoreCursor(); st = St.GROUND }
            'D' -> { lineFeed(); st = St.GROUND }
            'E' -> { cx = 0; lineFeed(); st = St.GROUND }
            'M' -> { reverseIndex(); st = St.GROUND }
            'H' -> { tabs[cx] = true; st = St.GROUND }
            'c' -> { reset(); st = St.GROUND }
            '=' -> { appKeypad = true; st = St.GROUND }
            '>' -> { appKeypad = false; st = St.GROUND }
            else -> st = St.GROUND
        }
    }

    private fun escIntermediate(b: Int) {
        when (inter) {
            '(' -> g0 = b.toChar()
            ')' -> g1 = b.toChar()
            '#' -> if (b == '8'.code) for (y in 0 until rows) for (x in 0 until cols) { grid[y].cp[x] = 'E'.code; grid[y].fg[x] = DEFAULT; grid[y].bg[x] = DEFAULT; grid[y].at[x] = 0 }
        }
        st = St.GROUND
    }

    private fun resetCsi() { np = 0; haveParam = false; priv = 0.toChar(); inter = 0.toChar(); params.fill(0); sub.clear(); colonSub = false }

    private fun csiByte(b: Int) {
        when {
            b in 0x30..0x39 -> { haveParam = true; if (np == 0) np = 1; val i = np - 1
                if (i < params.size) params[i] = minOf(params[i] * 10 + (b - 0x30), 1_000_000) }
            b == ';'.code -> { if (np == 0) np = 1; if (np < params.size) np++ ; haveParam = true }
            b == ':'.code -> { if (np == 0) np = 1; colonSub = true; sub.add(params[np - 1]); params[np - 1] = 0 }
            b in 0x3c..0x3f -> priv = b.toChar()                    // < = > ?
            b in 0x20..0x2f -> inter = b.toChar()
            b in 0x40..0x7e -> { csi(b.toChar()); st = St.GROUND }
            b < 0x20 -> control(b)
            else -> st = St.GROUND
        }
    }

    private fun p(i: Int, def: Int): Int = if (i < np && params[i] != 0) params[i] else def

    private fun csi(c: Char) {
        val n = p(0, 1)
        if (priv == '?') { if (c == 'h' || c == 'l') for (i in 0 until maxOf(np, 1)) privMode(params[i], c == 'h'); return }
        if (priv == '>' || priv == '=' || priv == '<') {
            if (c == 'c' && priv == '>') reply("\u001b[>0;0;0c")
            return
        }
        if (inter == '!' && c == 'p') { softReset(); return }
        if (inter != 0.toChar()) return                              // cursor style, request mode, and the like
        when (c) {
            'A' -> moveTo(cx, cy - n, clampRegion = true)
            'B', 'e' -> moveTo(cx, cy + n, clampRegion = true)
            'C', 'a' -> moveTo(cx + n, cy)
            'D' -> moveTo(cx - n, cy)
            'E' -> moveTo(0, cy + n, clampRegion = true)
            'F' -> moveTo(0, cy - n, clampRegion = true)
            'G', '`' -> moveTo(n - 1, cy)
            'd' -> moveTo(cx, (if (originMode) top else 0) + n - 1, clampRegion = originMode)
            'H', 'f' -> moveTo(p(1, 1) - 1, (if (originMode) top else 0) + p(0, 1) - 1, clampRegion = originMode)
            'I' -> { repeat(n) { cx = nextTab(cx) }; wrapPending = false }
            'Z' -> { repeat(n) { cx = prevTab(cx) }; wrapPending = false }
            'J' -> eraseDisplay(if (np == 0) 0 else params[0])
            'K' -> eraseLine(if (np == 0) 0 else params[0])
            'X' -> erase(cy, cx, minOf(cx + n, cols))
            'L' -> if (cy in top..bot) { scrollDown(cy, bot, minOf(n, bot - cy + 1)); cx = 0 }
            'M' -> if (cy in top..bot) { scrollUp(cy, bot, minOf(n, bot - cy + 1), save = false); cx = 0 }
            'P' -> deleteChars(minOf(n, cols - cx))
            '@' -> insertChars(minOf(n, cols - cx))
            'S' -> scrollUp(top, bot, minOf(n, bot - top + 1), save = top == 0 && !altScreen)
            'T' -> scrollDown(top, bot, minOf(n, bot - top + 1))
            'b' -> { if (lastChar != 0) repeat(minOf(n, 65536)) { put(lastChar) } }
            'm' -> sgr()
            'r' -> {
                val t = p(0, 1) - 1; val bt = if (np >= 2 && params[1] != 0) params[1] - 1 else rows - 1
                if (t < bt && bt < rows) { top = t; bot = bt; moveTo(0, if (originMode) top else 0) }
                else if (np == 0) { top = 0; bot = rows - 1; moveTo(0, 0) }
            }
            's' -> saveCursor()
            'u' -> restoreCursor()
            'g' -> { if (np == 0 || params[0] == 0) tabs[cx] = false else if (params[0] == 3) tabs.fill(false) }
            'h' -> for (i in 0 until maxOf(np, 1)) ansiMode(params[i], true)
            'l' -> for (i in 0 until maxOf(np, 1)) ansiMode(params[i], false)
            'n' -> when (if (np == 0) 0 else params[0]) {
                5 -> reply("\u001b[0n")
                6 -> reply("\u001b[${(if (originMode) cy - top else cy) + 1};${cx + 1}R")
            }
            'c' -> if (np == 0 || params[0] == 0) reply("\u001b[?1;2c")
            't' -> {}
        }
    }

    private fun ansiMode(m: Int, on: Boolean) { when (m) { 4 -> insertMode = on; 20 -> newlineMode = on } }

    private fun privMode(m: Int, on: Boolean) {
        when (m) {
            1 -> appCursorKeys = on
            6 -> { originMode = on; moveTo(0, if (on) top else 0) }
            7 -> autowrap = on
            25 -> cursorVisible = on
            47, 1047 -> switchScreen(on, clear = m == 1047 && !on, saveCursorToo = false)
            1049 -> switchScreen(on, clear = on, saveCursorToo = true)
            1000, 1002, 1003 -> mouseMode = if (on) m else if (mouseMode == m) 0 else mouseMode
            1004 -> focusEvents = on
            1006 -> mouseSgr = on
            2004 -> bracketedPaste = on
        }
    }

    private fun switchScreen(toAlt: Boolean, clear: Boolean, saveCursorToo: Boolean) {
        if (toAlt == altScreen) return
        if (toAlt) {
            if (saveCursorToo) saveCursor()
            altScreen = true; grid = alt
            if (clear) for (y in 0 until rows) alt[y] = Line(cols)
        } else {
            if (clear) for (y in 0 until rows) alt[y] = Line(cols)
            altScreen = false; grid = main
            if (saveCursorToo) restoreCursor()
        }
        wrapPending = false
    }

    private fun saveCursor() {
        savedX = cx; savedY = cy; savedFg = fg; savedBg = bg; savedAt = at; savedOrigin = originMode
        savedG0 = g0; savedG1 = g1; savedShift = shifted
    }

    private fun restoreCursor() {
        cx = savedX.coerceIn(0, cols - 1); cy = savedY.coerceIn(0, rows - 1); fg = savedFg; bg = savedBg; at = savedAt
        originMode = savedOrigin; g0 = savedG0; g1 = savedG1; shifted = savedShift; wrapPending = false
    }

    private fun moveTo(x: Int, y: Int, clampRegion: Boolean = false) {
        cx = x.coerceIn(0, cols - 1)
        // Moving up or down stops at the scroll region when the cursor is inside it (xterm); CUP does not.
        cy = if (clampRegion && originMode) y.coerceIn(top, bot)
             else if (clampRegion) { if (cy in top..bot) y.coerceIn(top, bot) else y.coerceIn(0, rows - 1) }
             else y.coerceIn(0, rows - 1)
        wrapPending = false
    }

    private fun sgr() {
        if (np == 0) { fg = DEFAULT; bg = DEFAULT; at = 0; return }
        // A colon group (38:2::r:g:b, 38:5:n, 4:3) is only understood as the last parameter, where
        // programs put it; its parts were set aside by the parser.
        val plain = if (sub.isNotEmpty()) np - 1 else np
        var i = 0
        while (i < plain) {
            val v = params[i]
            when {
                v == 0 -> { fg = DEFAULT; bg = DEFAULT; at = 0 }
                v == 1 -> at = at or BOLD
                v == 2 -> at = at or DIM
                v == 3 -> at = at or ITALIC
                v == 4 -> at = at or UNDERLINE
                v == 5 || v == 6 -> at = at or BLINK
                v == 7 -> at = at or REVERSE
                v == 8 -> at = at or INVISIBLE
                v == 9 -> at = at or STRIKE
                v == 21 -> at = at or UNDERLINE
                v == 22 -> at = at and (BOLD or DIM).inv()
                v == 23 -> at = at and ITALIC.inv()
                v == 24 -> at = at and UNDERLINE.inv()
                v == 25 -> at = at and BLINK.inv()
                v == 27 -> at = at and REVERSE.inv()
                v == 28 -> at = at and INVISIBLE.inv()
                v == 29 -> at = at and STRIKE.inv()
                v in 30..37 -> fg = v - 30
                v == 39 -> fg = DEFAULT
                v in 40..47 -> bg = v - 40
                v == 49 -> bg = DEFAULT
                v in 90..97 -> fg = v - 90 + 8
                v in 100..107 -> bg = v - 100 + 8
                v == 38 || v == 48 -> {
                    var colour: Int? = null
                    if (i + 1 < plain && params[i + 1] == 5 && i + 2 < plain) { colour = params[i + 2].coerceIn(0, 255); i += 2 }
                    else if (i + 1 < plain && params[i + 1] == 2 && i + 4 < plain) {
                        colour = TRUECOLOR or (params[i + 2].coerceIn(0, 255) shl 16) or (params[i + 3].coerceIn(0, 255) shl 8) or params[i + 4].coerceIn(0, 255)
                        i += 4
                    }
                    if (colour != null) { if (v == 38) fg = colour else bg = colour }
                }
            }
            i++
        }
        if (sub.isNotEmpty()) {
            val parts = sub + params[np - 1]
            when (parts[0]) {
                38, 48 -> colonColour(parts)?.let { if (parts[0] == 38) fg = it else bg = it }
                4 -> at = if (parts[1] == 0) at and UNDERLINE.inv() else at or UNDERLINE
            }
        }
    }

    private fun colonColour(parts: List<Int>): Int? {
        if (parts.size >= 3 && parts[1] == 5) return parts[2].coerceIn(0, 255)
        if (parts.size >= 5 && parts[1] == 2) {
            val rgb = parts.takeLast(3)
            return TRUECOLOR or (rgb[0].coerceIn(0, 255) shl 16) or (rgb[1].coerceIn(0, 255) shl 8) or rgb[2].coerceIn(0, 255)
        }
        return null
    }

    private fun endOsc() {
        val s = osc.toString()
        val semi = s.indexOf(';')
        if (semi > 0) {
            val code = s.substring(0, semi).toIntOrNull()
            if (code == 0 || code == 2) { title = s.substring(semi + 1); onTitle?.invoke(title) }
        }
        st = St.GROUND
    }

    // --- text ------------------------------------------------------------------------------------

    private fun width(cp: Int): Int = when {
        cp == 0x200b || cp == 0x200c || cp == 0x200d || cp in 0x0300..0x036f || cp in 0xfe00..0xfe0f -> 0
        cp in 0x1100..0x115f || cp in 0x2e80..0xa4cf || cp in 0xac00..0xd7a3 || cp in 0xf900..0xfaff ||
            cp in 0xfe30..0xfe6f || cp in 0xff00..0xff60 || cp in 0xffe0..0xffe6 || cp in 0x1f300..0x1f64f ||
            cp in 0x1f900..0x1f9ff || cp in 0x20000..0x3fffd -> 2
        else -> 1
    }

    private fun put(cp0: Int) {
        var cp = cp0
        val set = if (shifted) g1 else g0
        if (set == '0' && cp in 0x5f..0x7e) cp = GRAPHICS[cp - 0x5f].code
        val w = width(cp)
        if (w == 0) return                                       // a combining mark: no cell of its own here
        lastChar = cp
        if (wrapPending) {
            if (autowrap) { grid[cy].wrapped = true; cx = 0; lineFeed() }
            wrapPending = false
        }
        if (w == 2 && cx == cols - 1) {
            if (autowrap) { grid[cy].wrapped = true; cx = 0; lineFeed() } else return
        }
        val line = grid[cy]
        if (insertMode) insertChars(w)
        putCell(line, cx, cp)
        if (w == 2 && cx + 1 < cols) putCell(line, cx + 1, 0)
        if (cx + w >= cols) { cx = cols - 1; wrapPending = true } else cx += w
    }

    private fun putCell(line: Line, x: Int, cp: Int) {
        // overwriting half of a wide character blanks the other half
        if (line.cp[x] == 0 && x > 0) line.cp[x - 1] = ' '.code
        if (x + 1 < cols && line.cp[x + 1] == 0 && cp != 0) line.cp[x + 1] = ' '.code
        line.cp[x] = cp; line.fg[x] = fg; line.bg[x] = bg; line.at[x] = at
    }

    private fun lineFeed() {
        if (cy == bot) scrollUp(top, bot, 1, save = top == 0 && !altScreen) else if (cy < rows - 1) cy++
        wrapPending = false
    }

    private fun reverseIndex() {
        if (cy == top) scrollDown(top, bot, 1) else if (cy > 0) cy--
        wrapPending = false
    }

    private fun blank(): Line = Line(cols).also { l -> if (bg != DEFAULT) l.bg.fill(bg) }

    private fun scrollUp(t: Int, b: Int, n: Int, save: Boolean) {
        repeat(n) {
            val gone = grid.removeAt(t)
            if (save) { scrollback.addLast(gone); while (scrollback.size > scrollbackMax) scrollback.removeFirst(); onScrolled?.invoke() }
            grid.add(b, blank())
        }
    }

    private fun scrollDown(t: Int, b: Int, n: Int) {
        repeat(n) { grid.removeAt(b); grid.add(t, blank()) }
    }

    private fun erase(y: Int, from: Int, to: Int) {
        val l = grid[y]
        for (x in from until minOf(to, cols)) { l.cp[x] = ' '.code; l.fg[x] = DEFAULT; l.bg[x] = bg; l.at[x] = 0 }
    }

    private fun eraseLine(mode: Int) = when (mode) { 0 -> erase(cy, cx, cols); 1 -> erase(cy, 0, cx + 1); 2 -> erase(cy, 0, cols); else -> {} }

    private fun eraseDisplay(mode: Int) {
        when (mode) {
            0 -> { erase(cy, cx, cols); for (y in cy + 1 until rows) erase(y, 0, cols) }
            1 -> { for (y in 0 until cy) erase(y, 0, cols); erase(cy, 0, cx + 1) }
            2 -> for (y in 0 until rows) erase(y, 0, cols)
            3 -> scrollback.clear()
        }
    }

    private fun deleteChars(n: Int) {
        val l = grid[cy]
        for (x in cx until cols - n) { l.cp[x] = l.cp[x + n]; l.fg[x] = l.fg[x + n]; l.bg[x] = l.bg[x + n]; l.at[x] = l.at[x + n] }
        erase(cy, cols - n, cols)
    }

    private fun insertChars(n: Int) {
        val l = grid[cy]
        for (x in cols - 1 downTo cx + n) { l.cp[x] = l.cp[x - n]; l.fg[x] = l.fg[x - n]; l.bg[x] = l.bg[x - n]; l.at[x] = l.at[x - n] }
        erase(cy, cx, minOf(cx + n, cols))
    }

    private fun softReset() {
        fg = DEFAULT; bg = DEFAULT; at = 0; originMode = false; autowrap = true; insertMode = false
        cursorVisible = true; appCursorKeys = false; top = 0; bot = rows - 1; g0 = 'B'; g1 = 'B'; shifted = false
    }

    private fun reset() {
        softReset()
        if (altScreen) { altScreen = false; grid = main }
        for (y in 0 until rows) { main[y] = Line(cols); alt[y] = Line(cols) }
        cx = 0; cy = 0; wrapPending = false; mouseMode = 0; mouseSgr = false; bracketedPaste = false; appKeypad = false
        tabs = BooleanArray(cols).also { for (i in 8 until it.size step 8) it[i] = true }
    }

    // --- size ------------------------------------------------------------------------------------

    /** The window changed size. Rows lost at the bottom of the main screen keep the cursor's
     *  row on screen by moving the top ones into the scrollback; the alternate screen is redrawn by
     *  the program (it is told by the pty or asks again), so it is just cut or padded. */
    fun resize(newCols: Int, newRows: Int) {
        val nc = newCols.coerceAtLeast(1); val nr = newRows.coerceAtLeast(1)
        if (nc == cols && nr == rows) return
        if (nr < rows && !altScreen) {
            var drop = rows - nr
            // blank rows under the cursor go first, then the top ones into the scrollback
            while (drop > 0 && rows - 1 > cy && main.last().text().isEmpty()) { main.removeAt(main.size - 1); drop-- ; rows-- }
            while (drop > 0) { scrollback.addLast(main.removeAt(0)); cy = maxOf(cy - 1, 0); drop--; rows-- }
            while (scrollback.size > scrollbackMax) scrollback.removeFirst()
        }
        main = MutableList(main.size) { main[it].fit(nc) }
        alt = MutableList(alt.size) { alt[it].fit(nc) }
        while (main.size > nr) main.removeAt(main.size - 1)
        while (main.size < nr) main.add(Line(nc))
        while (alt.size > nr) alt.removeAt(alt.size - 1)
        while (alt.size < nr) alt.add(Line(nc))
        grid = if (altScreen) alt else main
        for (i in 0 until scrollback.size) scrollback[i] = scrollback[i].fit(nc)
        tabs = BooleanArray(nc).also { t -> for (i in 8 until nc step 8) t[i] = true }
        cols = nc; rows = nr; top = 0; bot = nr - 1
        cx = cx.coerceIn(0, nc - 1); cy = cy.coerceIn(0, nr - 1); wrapPending = false
    }

    // --- reading it ------------------------------------------------------------------------------

    /** A row of the screen (0 is the top). Not a copy: read it under the lock that feeds. */
    fun row(y: Int): Line = grid[y]

    /** A row of the scrollback (0 is the oldest). */
    fun history(i: Int): Line = scrollback.elementAt(i)

    fun text(y: Int): String = grid[y].text()

    /** The screen as text, a line per row, trailing blanks and rows removed (as the tests compare). */
    fun screenText(): String = (0 until rows).joinToString("\n") { text(it) }.trimEnd('\n')

    fun scrollbackText(): List<String> = scrollback.map { it.text() }

    /** The wheel, or a tap on a row: what the screen would send for a position (1-based cell). */
    fun mouseReport(button: Int, x: Int, y: Int, press: Boolean, motion: Boolean = false): ByteArray? {
        if (mouseMode == 0) return null
        if (motion && mouseMode == 1000) return null
        val b = button + if (motion) 32 else 0
        if (mouseSgr) return "\u001b[<$b;$x;$y${if (press) 'M' else 'm'}".toByteArray()
        if (x > 222 || y > 222) return null
        val code = if (press) b else 3 + (b and 0x3c)          // X10 reports a release as button 3
        return byteArrayOf(0x1b, '['.code.toByte(), 'M'.code.toByte(), (32 + code).toByte(), (32 + x).toByte(), (32 + y).toByte())
    }
}
