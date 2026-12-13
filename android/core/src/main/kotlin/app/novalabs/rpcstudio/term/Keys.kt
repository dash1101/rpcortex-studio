package app.novalabs.rpcstudio.term

/**
 * What a key press sends to a terminal program, as xterm sends it: the arrows and the editing keys
 * change shape when the program asked for application cursor keys (DECCKM), modified keys carry the
 * xterm modifier number, and a paste is wrapped when the program asked for bracketed paste.
 */
object Keys {
    enum class Key { UP, DOWN, RIGHT, LEFT, HOME, END, PAGE_UP, PAGE_DOWN, INSERT, DELETE, TAB, BACKTAB, ESC, ENTER, BACKSPACE }

    const val SHIFT = 1; const val ALT = 2; const val CTRL = 4

    private fun s(x: String) = x.toByteArray(Charsets.UTF_8)

    /** xterm's modifier parameter: 1 + shift + 2 alt + 4 ctrl. */
    private fun mod(m: Int) = 1 + (if (m and SHIFT != 0) 1 else 0) + (if (m and ALT != 0) 2 else 0) + (if (m and CTRL != 0) 4 else 0)

    fun key(k: Key, t: Terminal, modifiers: Int = 0): ByteArray {
        val m = modifiers and 7
        val csi = "\u001b["
        val letter = when (k) { Key.UP -> 'A'; Key.DOWN -> 'B'; Key.RIGHT -> 'C'; Key.LEFT -> 'D'; Key.HOME -> 'H'; Key.END -> 'F'; else -> null }
        if (letter != null) {
            return if (m != 0) s("${csi}1;${mod(m)}$letter")
            else if (t.appCursorKeys) s("\u001bO$letter") else s("$csi$letter")
        }
        val tilde = when (k) { Key.INSERT -> 2; Key.DELETE -> 3; Key.PAGE_UP -> 5; Key.PAGE_DOWN -> 6; else -> null }
        if (tilde != null) return if (m != 0) s("$csi$tilde;${mod(m)}~") else s("$csi$tilde~")
        return when (k) {
            Key.TAB -> if (m and SHIFT != 0) s("${csi}Z") else s("\t")
            Key.BACKTAB -> s("${csi}Z")
            Key.ESC -> s("\u001b")
            Key.ENTER -> if (m and ALT != 0) s("\u001b\r") else s("\r")
            Key.BACKSPACE -> if (m and ALT != 0) byteArrayOf(0x1b, 0x7f) else byteArrayOf(0x7f)
            else -> ByteArray(0)
        }
    }

    /** F1 to F12. */
    fun function(n: Int, modifiers: Int = 0): ByteArray {
        val m = modifiers and 7
        val ss3 = "PQRS"
        if (n in 1..4) return if (m != 0) s("\u001b[1;${mod(m)}${ss3[n - 1]}") else s("\u001bO${ss3[n - 1]}")
        val code = mapOf(5 to 15, 6 to 17, 7 to 18, 8 to 19, 9 to 20, 10 to 21, 11 to 23, 12 to 24)[n] ?: return ByteArray(0)
        return if (m != 0) s("\u001b[$code;${mod(m)}~") else s("\u001b[$code~")
    }

    /** A typed character, with Ctrl and Alt applied (Ctrl+C is 0x03; Alt+x is ESC x). */
    fun char(c: Int, modifiers: Int = 0): ByteArray {
        var cp = c
        var out = ByteArray(0)
        if (modifiers and CTRL != 0) {
            val ch = cp.toChar()
            val code = when {
                ch in 'a'..'z' -> ch - 'a' + 1
                ch in 'A'..'Z' -> ch - 'A' + 1
                ch == ' ' || ch == '2' || ch == '@' -> 0
                ch == '[' || ch == '3' -> 0x1b
                ch == '\\' || ch == '4' -> 0x1c
                ch == ']' || ch == '5' -> 0x1d
                ch == '^' || ch == '6' -> 0x1e
                ch == '_' || ch == '7' || ch == '/' -> 0x1f
                ch == '?' || ch == '8' -> 0x7f
                else -> -1
            }
            if (code >= 0) { cp = code; out = byteArrayOf(cp.toByte()) }
        }
        if (out.isEmpty()) out = String(Character.toChars(cp)).toByteArray(Charsets.UTF_8)
        return if (modifiers and ALT != 0) byteArrayOf(0x1b) + out else out
    }

    fun text(text: String): ByteArray = text.toByteArray(Charsets.UTF_8)

    /** Pasted text: wrapped in the bracketed-paste markers when the program asked, else as typed. */
    fun paste(text: String, t: Terminal): ByteArray {
        val clean = text.replace("\r\n", "\r").replace('\n', '\r')
        val body = text(if (t.bracketedPaste) clean.replace("\u001b[201~", "") else clean)
        return if (t.bracketedPaste) s("\u001b[200~") + body + s("\u001b[201~") else body
    }
}
