package app.novalabs.rpcstudio.term

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The emulator against the firmware's own virtual terminal cases (os/host/vterm_test.cpp in the
 * firmware repository: the same inputs and the same expected screens, since the board's `tabs` and the
 * phone must agree about what the OS prints) and against recordings of real programs checked against
 * the pyte emulator (TerminalRecordingsTest).
 */
class TerminalTest {
    private fun term(c: Int, r: Int) = Terminal(c, r)
    private fun Terminal.r(y: Int) = text(y)
    private fun Terminal.f(s: String) = feed(s)
    private fun Terminal.drip(s: String) { for (b in s.toByteArray()) feed(byteArrayOf(b)) }

    @Test fun textLinesAndTheCursor() {
        val t = term(20, 5)
        t.f("hello\nworld")
        // a bare LF keeps the column on a real terminal; the firmware's vterm returns to column 0
        // (its tabs always run behind a pty that does the CR), so feed CR LF as a program does
        val u = term(20, 5)
        u.f("hello\r\nworld")
        assertEquals("hello", u.r(0)); assertEquals("world", u.r(1))
        assertEquals(5, u.cx); assertEquals(1, u.cy)
        u.f("\rW"); assertEquals("World", u.r(1))
        u.f("\b\bxy"); assertEquals("xyrld", u.r(1), "backspace moves left, stops at 0, and does not erase")
        u.f("\r\n\tT"); assertEquals(9, u.cx); assertEquals("        T", u.r(2))
    }

    @Test fun wrappingIsLazy() {
        val t = term(10, 4)
        t.f("0123456789\r\nnext")
        assertEquals("0123456789", t.r(0)); assertEquals("next", t.r(1))
        t.f("\r\nabcdefghijKL")
        assertEquals("abcdefghij", t.r(2)); assertEquals("KL", t.r(3))
    }

    @Test fun scrolling() {
        val t = term(10, 3)
        t.f("a\r\nb\r\nc\r\nd")
        assertEquals("b", t.r(0)); assertEquals("c", t.r(1)); assertEquals("d", t.r(2))
        val v = term(10, 4)
        v.f("top\u001b[2;4r\u001b[4;1Hx\r\ny\r\nz")
        assertEquals("top", v.r(0))
        assertEquals("x", v.r(1)); assertEquals("y", v.r(2)); assertEquals("z", v.r(3))
        v.f("\u001b[r\u001b[1;1H\u001bM")
        assertEquals("", v.r(0)); assertEquals("top", v.r(1))
    }

    @Test fun cursorMovementAndErasing() {
        val t = term(20, 5)
        t.f("\u001b[3;5Hx\u001b[1;1Hy\u001b[2Bz\u001b[5Ga\u001b[A\u001b[2Cb")
        assertEquals("y", t.r(0)); assertEquals(" z  a", t.r(2)); assertEquals("       b", t.r(1))
        val e = term(10, 3)
        e.f("abcdefghij\r\n0123456789\r\nABCDEFGHIJ\u001b[2;5H\u001b[K")
        assertEquals("0123", e.r(1))
        e.f("\u001b[1K"); assertEquals("", e.r(1))
        e.f("\u001b[J"); assertEquals("abcdefghij", e.r(0)); assertEquals("", e.r(2))
        e.f("\u001b[2J"); assertEquals("", e.r(0))
    }

    @Test fun theLineEditorsOwnSequences() {
        val t = term(30, 3)
        t.f("root@vela:/> ls\u001b[90mblk\u001b[0m\u001b[3D")
        assertEquals("root@vela:/> lsblk", t.r(0))
        assertEquals(8, t.row(0).fg[15], "the suggestion is drawn in grey")
        assertEquals(15, t.cx)
        t.f("\u001b[K"); assertEquals("root@vela:/> ls", t.r(0))
        t.f("\u001b[1;3H\u001b[2P"); assertEquals("ro@vela:/> ls", t.r(0))
        t.f("\u001b[2@"); assertEquals("ro  @vela:/> ls", t.r(0))
        val l = term(5, 4)
        l.f("a\r\nb\r\nc\r\nd\u001b[2;1H\u001b[L")
        assertEquals("", l.r(1)); assertEquals("b", l.r(2)); assertEquals("c", l.r(3))
        l.f("\u001b[2M"); assertEquals("c", l.r(1)); assertEquals("", l.r(2))
    }

    @Test fun coloursAndAttributes() {
        val t = term(40, 2)
        t.f("\u001b[96m[\u001b[97m@\u001b[96m] \u001b[0mok \u001b[1;31mR\u001b[7mV\u001b[22;27mn\u001b[0;2;4mu")
        fun l() = t.row(0)
        assertEquals(14, l().fg[0]); assertEquals(15, l().fg[1])
        assertEquals(Terminal.DEFAULT, l().fg[4]); assertEquals(0, l().at[4])
        assertEquals(1, l().fg[7]); assertEquals(Terminal.BOLD, l().at[7])
        assertEquals(Terminal.BOLD or Terminal.REVERSE, l().at[8])
        assertEquals(1, l().fg[9]); assertEquals(0, l().at[9])
        assertEquals(Terminal.DIM or Terminal.UNDERLINE, l().at[10])
        t.f("\u001b[0m\u001b[38;5;2mg\u001b[38;2;1;2;3mt\u001b[41mb")
        assertEquals(2, l().fg[11])
        assertEquals(Terminal.TRUECOLOR or 0x010203, l().fg[12])
        assertEquals('b'.code, l().cp[13]); assertEquals(1, l().bg[13])
        // the colon form some programs use
        t.f("\u001b[0m\u001b[38:2::9:8:7mc\u001b[48:5:200md")
        assertEquals(Terminal.TRUECOLOR or 0x090807, l().fg[14]); assertEquals(200, l().bg[15])
    }

    @Test fun utf8SplitAnywhere() {
        val t = term(20, 2)
        t.drip("x ••>  °C")
        assertEquals("x ••>  °C", t.r(0))
        assertEquals(9, t.cx, "a character beyond ASCII is one column")
        t.feed(byteArrayOf(0xe2.toByte(), 0x80.toByte(), 'A'.code.toByte()))
        assertTrue(t.r(0).contains("�A"), "a broken sequence is a replacement and what follows survives")
    }

    @Test fun wideCharactersTakeTwoCells() {
        val t = term(10, 2)
        t.f("a漢b")
        assertEquals("a漢b", t.r(0)); assertEquals(4, t.cx)
        val u = term(4, 2)
        u.f("abc漢")
        assertEquals("abc", u.r(0)); assertEquals("漢", u.r(1), "a wide character that does not fit wraps whole")
    }

    @Test fun splitSequencesAndUnknownOnes() {
        val t = term(20, 3)
        t.drip("\u001b[2;3Hab\u001b[1;31mc")
        assertEquals("  abc", t.r(1)); assertEquals(1, t.row(1).fg[4])
        t.f("\u001b]0;a title\u0007d\u001b[>4;1me\u001bP\$q\u001b\\f\u001b(Bg")
        assertEquals("  abcdefg", t.r(1), "OSC, private CSI, DCS and charset selects are consumed whole")
        assertEquals("a title", t.title)
        t.f("\u001b[999;999Hz"); assertEquals(19, t.cx); assertEquals(2, t.cy)
    }

    @Test fun theAlternateScreenAsTuitermUsesIt() {
        val t = term(20, 4)
        t.f("shell line\r\nprompt> ")
        val cx = t.cx; val cy = t.cy
        t.f("\u001b[?1049h\u001b[?25l\u001b[?1000h\u001b[?1002h\u001b[?1006h\u001b[2J\u001b[1;1Happ screen")
        assertTrue(t.altScreen); assertFalse(t.cursorVisible)
        assertEquals(1002, t.mouseMode); assertTrue(t.mouseSgr)
        assertEquals("app screen", t.r(0)); assertEquals("", t.r(1))
        t.f("\u001b[?1000l\u001b[?1002l\u001b[?1006l\u001b[0m\u001b[?25h\u001b[?1049l")
        assertFalse(t.altScreen); assertTrue(t.cursorVisible); assertEquals(0, t.mouseMode)
        assertEquals("shell line", t.r(0)); assertEquals("prompt>", t.r(1))
        assertEquals(cx, t.cx); assertEquals(cy, t.cy)
    }

    @Test fun answers() {
        val t = term(20, 5)
        val got = StringBuilder()
        t.onReply = { got.append(String(it)) }
        t.f("\u001b[3;7H\u001b[6n\u001b[5n")
        assertEquals("\u001b[3;7R\u001b[0n", got.toString())
    }

    @Test fun scrollbackKeepsWhatLeavesTheTop() {
        val t = term(20, 4)
        for (i in 1..10) t.f("line $i\r\n")
        assertEquals(7, t.scrollbackSize)
        assertEquals("line 1", t.scrollbackText()[0]); assertEquals("line 7", t.scrollbackText()[6])
        assertEquals("line 8", t.r(0))
        t.f("abcdefghijklmnopqrstuvwxyz")
        assertEquals(8, t.scrollbackSize, "a wrapped line scrolls the top off too")
        t.f("\u001b[2S"); assertEquals(10, t.scrollbackSize)
    }

    @Test fun scrollbackIgnoresRegionsAndTheAlternateScreen() {
        val t = term(20, 4)
        t.f("top\r\n\u001b[2;4r\u001b[4;1H")
        t.f("\r\na\r\nb\r\nc")
        assertEquals(0, t.scrollbackSize, "a scroll region below the top line keeps nothing")
        t.f("\u001b[r\u001b[1;1H\u001b[M")
        assertEquals(0, t.scrollbackSize, "nor does deleting the top line")
        t.f("\u001b[?1049h\u001b[4;1H\r\nx\r\ny\r\nz")
        assertEquals(0, t.scrollbackSize, "nor the alternate screen")
        t.f("\u001b[?1049l\u001b[4;1H\r\nback")
        assertEquals(1, t.scrollbackSize, "back on the main screen, kept again")
    }

    @Test fun resizeKeepsThePromptOnScreen() {
        val t = term(20, 6)
        t.f("one\r\ntwo\r\nthree\r\nfour\r\nfive\r\n$ ")
        t.resize(20, 3)
        assertEquals(listOf("one", "two", "three"), t.scrollbackText())
        assertEquals("$", t.r(2))
        t.f("x"); assertEquals("$ x", t.r(2))
        t.resize(30, 4)
        assertEquals(30, t.cols); assertEquals(4, t.rows); assertEquals("$ x", t.screenText().lines().first { it.startsWith("$") })
    }

    @Test fun tabStops() {
        val t = term(30, 3)
        t.f("a\tb\tc\r\n\u001b[3g\u001b[1;11H\u001bH\r\nx\ty")
        // all stops cleared, then one set at column 10: a tab from column 0 goes there
        assertEquals("x         y", t.r(1))
        val u = term(20, 2)
        u.f("\u001b[I\u001b[I"); assertEquals(16, u.cx)
        u.f("\u001b[Z"); assertEquals(8, u.cx)
    }

    @Test fun decLineDrawing() {
        val t = term(10, 2)
        t.f("\u001b(0lqk\u001b(B lqk")
        assertEquals("┌─┐ lqk", t.r(0))
    }

    @Test fun insertModeAndRepeat() {
        val t = term(10, 2)
        t.f("abcd\u001b[1;2H\u001b[4hXY\u001b[4l")
        assertEquals("aXYbcd", t.r(0))
        t.f("\u001b[2;1Hz\u001b[3b")
        assertEquals("zzzz", t.r(1))
    }

    @Test fun originModeAndSaveRestore() {
        val t = term(10, 6)
        t.f("\u001b[2;5r\u001b[?6h\u001b[1;1Hx")
        assertEquals("x", t.r(1), "with origin mode, row 1 is the top of the region")
        t.f("\u001b[?6l\u001b[3;3H\u001b7\u001b[1;1H\u001b8y")
        assertEquals("  y", t.r(2))
    }

    @Test fun mouseAndKeyModes() {
        val t = term(20, 5)
        assertEquals(null, t.mouseReport(0, 3, 4, true))
        t.f("\u001b[?1000h\u001b[?1006h")
        assertEquals("\u001b[<0;3;4M", String(t.mouseReport(0, 3, 4, true)!!))
        assertEquals("\u001b[<0;3;4m", String(t.mouseReport(0, 3, 4, false)!!))
        assertEquals(null, t.mouseReport(0, 3, 4, true, motion = true), "motion is not reported in click mode")
        t.f("\u001b[?1006l")
        assertEquals(listOf(0x1b, '['.code, 'M'.code, 32, 35, 36), t.mouseReport(0, 3, 4, true)!!.map { it.toInt() and 0xff })
        t.f("\u001b[?1h\u001b=\u001b[?2004h")
        assertTrue(t.appCursorKeys); assertTrue(t.appKeypad); assertTrue(t.bracketedPaste)
        t.f("\u001bc")
        assertFalse(t.appCursorKeys); assertEquals(0, t.mouseMode)
    }

    @Test fun badInputDoesNotBreakIt() {
        val t = term(10, 3)
        val rnd = java.util.Random(7)
        val junk = ByteArray(20000); rnd.nextBytes(junk)
        t.feed(junk)
        t.f("\u001b[0m\u001bc\u001b[2J\u001b[1;1Hok")
        assertEquals("ok", t.r(0))
        t.f("\u001b[99999999999;99999999999H\u001b[99999999999A\u001b[99999999999@\u001b[99999999999L")
        assertTrue(t.cx in 0..9 && t.cy in 0..2)
    }
}
