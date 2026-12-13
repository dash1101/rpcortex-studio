package app.novalabs.rpcstudio.term

import app.novalabs.rpcstudio.term.Keys.ALT
import app.novalabs.rpcstudio.term.Keys.CTRL
import app.novalabs.rpcstudio.term.Keys.Key
import app.novalabs.rpcstudio.term.Keys.SHIFT
import kotlin.test.Test
import kotlin.test.assertEquals

class KeysTest {
    private fun s(b: ByteArray) = b.joinToString("") { if (it in 32..126) it.toInt().toChar().toString() else "<%02x>".format(it) }

    @Test fun arrowsFollowTheApplicationMode() {
        val t = Terminal(10, 3)
        assertEquals("<1b>[A", s(Keys.key(Key.UP, t)))
        t.feed("\u001b[?1h")
        assertEquals("<1b>OA", s(Keys.key(Key.UP, t)))
        assertEquals("<1b>OD", s(Keys.key(Key.LEFT, t)))
        assertEquals("<1b>[1;5C", s(Keys.key(Key.RIGHT, t, CTRL)), "a modifier forces the CSI form")
        assertEquals("<1b>[1;2A", s(Keys.key(Key.UP, t, SHIFT)))
        assertEquals("<1b>[1;3H", s(Keys.key(Key.HOME, t, ALT)))
    }

    @Test fun editingKeys() {
        val t = Terminal(10, 3)
        assertEquals("<1b>[3~", s(Keys.key(Key.DELETE, t)))
        assertEquals("<1b>[5~", s(Keys.key(Key.PAGE_UP, t)))
        assertEquals("<1b>[6;5~", s(Keys.key(Key.PAGE_DOWN, t, CTRL)))
        assertEquals("<09>", s(Keys.key(Key.TAB, t)))
        assertEquals("<1b>[Z", s(Keys.key(Key.TAB, t, SHIFT)))
        assertEquals("<1b>", s(Keys.key(Key.ESC, t)))
        assertEquals("<0d>", s(Keys.key(Key.ENTER, t)))
        assertEquals("<7f>", s(Keys.key(Key.BACKSPACE, t)))
    }

    @Test fun functionKeys() {
        assertEquals("<1b>OP", s(Keys.function(1)))
        assertEquals("<1b>[15~", s(Keys.function(5)))
        assertEquals("<1b>[21~", s(Keys.function(10)))
        assertEquals("<1b>[1;2Q", s(Keys.function(2, SHIFT)))
    }

    @Test fun controlAndAltCharacters() {
        assertEquals("<03>", s(Keys.char('c'.code, CTRL)))
        assertEquals("<03>", s(Keys.char('C'.code, CTRL)))
        assertEquals("<1a>", s(Keys.char('z'.code, CTRL)))
        assertEquals("<1b>", s(Keys.char('['.code, CTRL)))
        assertEquals("<00>", s(Keys.char(' '.code, CTRL)))
        assertEquals("<1b>x", s(Keys.char('x'.code, ALT)))
        assertEquals("<1b><04>", s(Keys.char('d'.code, ALT or CTRL)))
        assertEquals("a", s(Keys.char('a'.code)))
        assertEquals("é".toByteArray().toList(), Keys.char(0xe9).toList(), "UTF-8")
    }

    @Test fun pasteIsBracketedOnlyWhenAsked() {
        val t = Terminal(10, 3)
        assertEquals("a<0d>b", s(Keys.paste("a\nb", t)))
        t.feed("\u001b[?2004h")
        assertEquals("<1b>[200~a<0d>b<1b>[201~", s(Keys.paste("a\r\nb", t)))
        assertEquals("<1b>[200~xy<1b>[201~", s(Keys.paste("x\u001b[201~y", t)), "an embedded end marker cannot end the paste early")
    }
}
