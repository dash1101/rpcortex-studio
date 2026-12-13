package app.novalabs.rpcstudio.term

import app.novalabs.rpcstudio.link.Device
import app.novalabs.rpcstudio.link.LocalSshd
import app.novalabs.rpcstudio.link.MockTransport
import app.novalabs.rpcstudio.link.SshAuth
import app.novalabs.rpcstudio.link.SshKey
import app.novalabs.rpcstudio.link.SshShell
import app.novalabs.rpcstudio.link.Timing
import app.novalabs.rpcstudio.link.Transport
import org.junit.jupiter.api.Assumptions.assumeTrue
import java.util.concurrent.LinkedBlockingQueue
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class TerminalSessionTest {
    private val open = ArrayList<AutoCloseable>()
    private fun <T : AutoCloseable> keep(x: T): T { open.add(x); return x }
    @AfterTest fun closeAll() { open.reversed().forEach { try { it.close() } catch (_: Exception) { } } }

    private fun waitFor(what: String, ms: Long = 8000, ok: () -> Boolean) {
        val end = System.nanoTime() + ms * 1_000_000
        while (System.nanoTime() < end) { if (ok()) return; Thread.sleep(20) }
        throw AssertionError("timed out waiting for $what")
    }

    /** A transport that records what is written and lets the test say what arrives. */
    private class Pipe : Transport {
        val inbox = LinkedBlockingQueue<ByteArray>()
        val written = java.io.ByteArrayOutputStream()
        override val name = "pipe"
        override fun read(timeoutMs: Long): ByteArray = inbox.poll(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS) ?: ByteArray(0)
        override fun write(data: ByteArray) { synchronized(written) { written.write(data) } }
        override fun close() {}
        fun sent(): String = synchronized(written) { written.toString("ISO-8859-1") }
    }

    @Test fun whatArrivesIsDrawnAndWhatIsTypedIsSent() {
        val p = Pipe()
        val s = keep(TerminalSession(p, 20, 4))
        p.inbox.put("login: ".toByteArray())
        waitFor("text") { synchronized(s.term) { s.term.text(0) } == "login:" }
        s.sendText("root"); s.sendKey(Keys.Key.ENTER); s.sendChar('c'.code, Keys.CTRL)
        assertEquals("root\r\u0003", p.sent())
    }

    @Test fun aProgramThatAsksTheWindowSizeGetsTheRealOne() {
        // os/shell/tuiterm.cpp: save, go far, ask where the cursor is, restore.
        val p = Pipe()
        val s = keep(TerminalSession(p, 100, 30))
        p.inbox.put("\u001b[s\u001b[999;999H\u001b[6n\u001b[u".toByteArray())
        waitFor("the reply") { p.sent().contains("R") }
        assertEquals("\u001b[30;100R", p.sent())
    }

    @Test fun answersSplitAcrossReadsStillAnswer() {
        val p = Pipe()
        keep(TerminalSession(p, 80, 24))
        p.inbox.put("\u001b[".toByteArray()); p.inbox.put("5".toByteArray()); p.inbox.put("n".toByteArray())
        waitFor("status report") { p.sent() == "\u001b[0n" }
    }

    @Test fun resizeIsPassedOn() {
        val p = Pipe()
        var told: Pair<Int, Int>? = null
        val s = keep(TerminalSession(p, 80, 24, remoteResize = { c, r -> told = c to r }))
        s.resize(100, 40)
        assertEquals(100 to 40, told)
        assertEquals(100, s.term.cols); assertEquals(40, s.term.rows)
        told = null; s.resize(100, 40)
        assertEquals(null, told, "no change, nothing sent")
    }

    @Test fun theEndOfTheConnectionIsReported() {
        val p = object : Transport {
            var n = 0
            override val name = "x"
            override fun read(timeoutMs: Long): ByteArray { if (n++ > 2) throw app.novalabs.rpcstudio.link.DeviceGone("closed"); return "hi".toByteArray() }
            override fun write(data: ByteArray) {}
            override fun close() {}
        }
        val s = keep(TerminalSession(p, 20, 3))
        waitFor("the end") { s.ended != null }
        assertEquals("hihihi", s.term.text(0).take(6))
    }

    @Test fun overUsbTheLinkIsLeftForTheConsoleAndComesBack() {
        // The mock device is the board's console: link mode, then BYE, then its prompt, then link again.
        val t = MockTransport(); keep(AutoCloseable { t.close() })
        val d = Device(t, timing = Timing.fast()).connect()
        assertEquals("pico2_w", d.hello["board"])
        val raw = d.leaveLink()
        assertNotNull(raw)
        val s = TerminalSession(raw, 80, 24)
        s.sendText("echo from the console"); s.sendKey(Keys.Key.ENTER)
        waitFor("the echo") { (0 until 24).any { synchronized(s.term) { s.term.text(it) }.contains("from the console") } }
        // Leaving the terminal: stop reading, then link mode again on the same console.
        s.detach()
        assertEquals("pico2_w", d.connect().hello["board"])
        assertEquals("hello", d.exec("echo hello").text.trim(), "and link mode works again")
    }

    @Test fun aShellOverSshWithAPtyAndAWindowChange() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val key = SshKey.generate("term-test")
        val sshd = keep(LocalSshd(null, authorizedKey = key.public))
        val user = System.getProperty("user.name")
        val shell = SshShell("127.0.0.1", sshd.port, user, SshAuth.Key(key), sshd.fingerprint, 90, 30)
        val s = keep(TerminalSession(shell, 90, 30, remoteResize = { c, r -> shell.resize(c, r) }))
        fun screen() = synchronized(s.term) { s.term.screenText() }
        s.sendText("stty size; printf 'a\\tb\\n'\r")
        waitFor("stty") { screen().contains("30 90") }
        assertTrue(screen().lines().any { it.matches(Regex("a {7}b")) }, "a tab reaches the next stop:\n" + screen())
        s.resize(70, 20)
        s.sendText("stty size\r")
        waitFor("the new size") { screen().contains("20 70") }
        // a full-screen program: less on a file, then q, and the shell is back on its own screen
        s.sendText("seq 1 100 > /tmp/term-test-seq.txt; TERM=xterm-256color less /tmp/term-test-seq.txt\r")
        waitFor("less on the alternate screen") { s.term.altScreen && synchronized(s.term) { s.term.text(0) } == "1" }
        s.sendText(" ")
        waitFor("the next page") { synchronized(s.term) { s.term.text(0) } == "20" }
        s.sendText("q")
        waitFor("the shell again") { !s.term.altScreen }
        java.io.File("/tmp/term-test-seq.txt").delete()
        s.sendText("exit\r")
        waitFor("the session to end") { s.ended != null }
    }
}
