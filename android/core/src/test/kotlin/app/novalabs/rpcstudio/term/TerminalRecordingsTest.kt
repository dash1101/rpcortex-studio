package app.novalabs.rpcstudio.term

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * What the emulator shows after real programs' output, against what the pyte emulator shows after
 * the same bytes. The recordings (src/test/resources/term/NAME.bin) were taken from the programs
 * running on a pty (python/record_term.py), and NAME.txt is pyte's screen: a header line
 * "COLSxROWS CX CY", then the rows. `tabs` is a shell printing tab characters, `htop` a full-screen
 * monitor, `tmux` a window list under a status line (which is what the board's `tabs` looks like),
 * `vim` and `less` scroll regions, insert and delete line and reverse video.
 */
class TerminalRecordingsTest {
    private fun res(name: String): ByteArray =
        TerminalRecordingsTest::class.java.getResourceAsStream("/term/$name")!!.readBytes()

    private fun check(name: String, drip: Boolean) {
        val want = String(res("$name.txt")).trimEnd('\n').lines()
        val (size, cx, cy) = want[0].split(" ").let { Triple(it[0], it[1].toInt(), it[2].toInt()) }
        val (cols, rows) = size.split("x").map { it.toInt() }
        val t = Terminal(cols, rows)
        val data = res("$name.bin")
        if (drip) for (b in data) t.feed(byteArrayOf(b)) else t.feed(data)
        val have = t.screenText().lines()
        val expected = want.drop(1)
        for (y in 0 until maxOf(have.size, expected.size)) {
            assertEquals(expected.getOrElse(y) { "" }, have.getOrElse(y) { "" }, "$name row $y")
        }
        assertEquals(cx, t.cx, "$name cursor column"); assertEquals(cy, t.cy, "$name cursor row")
    }

    @Test fun tabs() = check("tabs", false)
    @Test fun htop() = check("htop", false)
    @Test fun tmux() = check("tmux", false)
    @Test fun vim() = check("vim", false)
    @Test fun less() = check("less", false)

    // The same bytes one at a time: a serial line, or an SSH packet boundary anywhere.
    @Test fun tabsOneByteAtATime() = check("tabs", true)
    @Test fun htopOneByteAtATime() = check("htop", true)
    @Test fun tmuxOneByteAtATime() = check("tmux", true)
    @Test fun vimOneByteAtATime() = check("vim", true)
    @Test fun lessOneByteAtATime() = check("less", true)

    @Test fun theRecordingsAreNotEmpty() {
        for (n in listOf("tabs", "htop", "tmux", "vim", "less")) assertTrue(res("$n.bin").size > 30, n)
        assertTrue(String(res("tabs.bin")).contains('\t'), "tabs.bin holds real tab characters")
        assertTrue(String(res("htop.bin"), Charsets.ISO_8859_1).contains("\u001b[?1049h"), "htop takes the alternate screen")
    }
}
