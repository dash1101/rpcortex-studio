package app.novalabs.rpcstudio.link

import org.junit.jupiter.api.Assumptions.assumeTrue
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PairByAddressTest {
    private val closers = ArrayList<AutoCloseable>()
    @AfterTest fun closeAll() { closers.reversed().forEach { try { it.close() } catch (_: Exception) { } } }
    private fun <T : AutoCloseable> keep(c: T): T { closers.add(c); return c }
    private val secret = "hunter2-not-a-real-password"

    @Test fun `addresses are read and checked before anything is sent`() {
        assertEquals(PairByAddress.Target("100.64.1.2", 22), PairByAddress.parse("100.64.1.2"))
        assertEquals(PairByAddress.Target("10.0.0.7", 2222), PairByAddress.parse("10.0.0.7:2222"))
        assertEquals(PairByAddress.Target("10.0.0.7", 2200), PairByAddress.parse("10.0.0.7", "2200"), "a port field wins")
        assertEquals(PairByAddress.Target("board.tail1234.ts.net", 22), PairByAddress.parse(" board.tail1234.ts.net "))
        assertEquals(PairByAddress.Target("fd7a:115c::1", 2022), PairByAddress.parse("[fd7a:115c::1]:2022"))
        for (bad in listOf("", "  ", "no spaces here", "host/path", "-bad", "a..b?"))
            assertFailsWith<RpcError>(bad) { PairByAddress.parse(bad) }
        assertFailsWith<RpcError> { PairByAddress.parse("10.0.0.7", "0") }
        assertFailsWith<RpcError> { PairByAddress.parse("10.0.0.7", "70000") }
        assertFailsWith<RpcError> { PairByAddress.parse("10.0.0.7:abc") }
    }

    @Test fun `tailnet addresses are told`() {
        assertTrue(PairByAddress.isTailnet("100.64.0.1")); assertTrue(PairByAddress.isTailnet("100.127.9.9"))
        assertTrue(PairByAddress.isTailnet("pico.tail-scales.ts.net"))
        assertFalse(PairByAddress.isTailnet("100.128.0.1")); assertFalse(PairByAddress.isTailnet("192.168.1.5"))
    }

    @Test fun `look reads the host key and sends no sign in`() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val s = keep(LocalSshd(null))
        val seen = PairByAddress.look(PairByAddress.Target("127.0.0.1", s.port))
        assertEquals(s.fingerprint, seen.fingerprint)
        assertTrue("RPCortex" in seen.banner, seen.banner)
        Thread.sleep(500)                        // the server logs after the client has gone
        val log = s.log.readText()
        assertFalse("Failed" in log || "Accepted" in log || "Invalid user" in log, "no sign in was tried: $log")
    }

    @Test fun `a server that is not a board is refused, and a closed port says so`() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val plain = keep(LocalSshd(null, addendum = "plain"))
        val e = assertFailsWith<RpcError> { PairByAddress.look(PairByAddress.Target("127.0.0.1", plain.port)) }
        assertTrue("not an RPCortex board" in e.message!!, e.message)
        val dead = java.net.ServerSocket(0).use { it.localPort }
        val e2 = assertFailsWith<RpcError> { PairByAddress.look(PairByAddress.Target("127.0.0.1", dead), timeoutMs = 2000) }
        assertTrue("refused" in e2.message!!, e2.message)
    }

    @Test fun `a wrong password is turned away in words, and never shown`() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val s = keep(LocalSshd(null))
        val t = PairByAddress.Target("127.0.0.1", s.port)
        val e = assertFailsWith<RpcError> { PairByAddress.pair(t, System.getProperty("user.name"), secret, s.fingerprint, SshKey.generate("t")) }
        assertTrue("turned the password away" in e.message!!, e.message)
        assertFalse(secret in e.message!! || secret in e.toString())
        assertTrue("Failed password" in s.log.readText() || "Failed keyboard" in s.log.readText() || "authentication failure" in s.log.readText().lowercase(),
                   "the server saw the attempt: " + s.log.readText().takeLast(400))
    }

    @Test fun `the password goes only to the board whose key was checked`() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val s = keep(LocalSshd(null))
        val t = PairByAddress.Target("127.0.0.1", s.port)
        val other = "SHA256:" + "A".repeat(43)
        val e = assertFailsWith<RpcError> { PairByAddress.pair(t, System.getProperty("user.name"), secret, other, SshKey.generate("t")) }
        assertTrue("password was not sent" in e.message!!, e.message)
        assertFalse(secret in e.message!!)
        Thread.sleep(500)
        val log = s.log.readText()
        assertFalse("Failed password" in log || "Accepted password" in log || "authentication failure" in log.lowercase(), "no password attempt reached the server: $log")
    }

    @Test fun `no account, no password, or an unseen key stops before any connection`() {
        val key = SshKey.generate("t")
        val t = PairByAddress.Target("127.0.0.1", 9)
        val fp = "SHA256:" + "B".repeat(43)
        assertTrue("password" in assertFailsWith<RpcError> { PairByAddress.pair(t, "root", "", fp, key) }.message!!)
        assertTrue("account" in assertFailsWith<RpcError> { PairByAddress.pair(t, "ro ot", "x", fp, key) }.message!!)
        assertTrue("look at the board" in assertFailsWith<RpcError> { PairByAddress.pair(t, "root", "x", "", key) }.message!!)
    }

    @Test fun `the whole pairing over a real SSH session, signed in with a key`() {
        assumeTrue(LocalSshd.available(), "no sshd on this computer")
        val key = SshKey.generate("studio-test")
        val s = keep(LocalSshd(LocalSshd.mockLink(), authorizedKey = key.public))
        val d = keep(Device(SshTransport("127.0.0.1", s.port, System.getProperty("user.name"), key, s.fingerprint),
                            timing = Timing.fast(), sudoPassword = { "rootpw" })).connectLinked()
        assertEquals("root", d.hello["user"])
        val t = PairByAddress.Target("127.0.0.1", s.port)
        // the board's own `ssh server fingerprint` is the mock's; the checked key is the real one, so this is refused
        val e = assertFailsWith<RpcError> { Pairing.pair(d, key, reached = t, expectedFingerprint = s.fingerprint) }
        assertTrue("not the" in e.message!! && "checked" in e.message!!, e.message)
        // and with the board's own fingerprint it pairs, at the address it was reached at
        val p = Pairing.pair(d, key, reached = PairByAddress.Target("100.64.1.2", 2222),
                             expectedFingerprint = "SHA256:q1w2e3r4t5y6u7i8o9p0aAsSdDfFgGhHjJkKlLzZx")
        assertEquals("100.64.1.2", p.host); assertEquals(2222, p.port); assertEquals("root", p.user)
        assertTrue(String(d.get("/home/root/.ssh/authorized_keys")).contains(key.public.split(" ")[1]), "the key is on the board")
    }
}
