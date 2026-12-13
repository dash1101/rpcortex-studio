package app.novalabs.rpcstudio.link

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The package screen's work against a mock board that answers as the firmware's commands do. */
class PackagesDeviceTest {
    private val opened = ArrayList<MockTransport>()
    private fun board(opts: String = """{"fw": true}"""): Pair<Device, MockTransport> {
        val t = MockTransport(opts).also { opened.add(it) }
        val d = Device(t, timing = Timing.fast(), sudoPassword = { "rootpw" }).connect()
        return d to t
    }
    @AfterTest fun closeAll() { opened.forEach { it.close() } }

    @Test fun `the board's version and features are read`() {
        val (d, _) = board()
        val h = Packages.readHost(d)
        assertEquals(listOf("wifi", "ssh", "sd", "tunnel", "tabs"), h.features)
        assertTrue(h.os != null && h.os!!.startsWith("2.0"), "${h.os}")
        assertNull(h.apiMajor, "no firmware shows the API to a host yet")
    }

    @Test fun `firmware that does not list its features leaves them unknown`() {
        val (d, _) = board("""{"fw": true, "_attrs": {"features": null}}""")
        assertNull(Packages.readHost(d).features)
    }

    @Test fun `installed packages from _pkgs`() {
        val (d, _) = board()
        val got = Packages.readInstalled(d)
        assertEquals(listOf("greet" to "1.0"), got.list.map { it.name to it.ver })
        assertEquals("pico2_w", got.board)
    }

    @Test fun `installed packages from pkg list when the firmware has no _pkgs`() {
        val (d, _) = board("{}")
        assertEquals(listOf("greet" to "1.0"), Packages.readInstalled(d).list.map { it.name to it.ver })
    }

    @Test fun `install sends the file, installs it with sudo and tidies up`() {
        val (d, t) = board()
        val r = Packages.install(d, "RPCAPP calc 1.2\nbody-bytes-here".toByteArray(), "calc.app")
        assertEquals(0, r.rc, r.text)
        assertEquals("1.2", Packages.readInstalled(d).list.first { it.name == "calc" }.ver)
        assertNull(d.stat("/tmp/calc.app"), "the copy in /tmp is removed")
        d.close()
        assertTrue("\"calc\": \"1.2\"" in t.state, t.state)
    }

    @Test fun `a refused install is the board's own answer, and the copy is still removed`() {
        val (d, _) = board()
        val r = Packages.install(d, "not a package".toByteArray(), "junk.app")
        assertTrue(r.rc != 0, "the board refuses it: ${r.text}")
        assertNull(d.stat("/tmp/junk.app"))
    }

    @Test fun `remove`() {
        val (d, _) = board()
        Packages.remove(d, "greet")
        assertTrue(Packages.readInstalled(d).list.none { it.name == "greet" })
        assertFailsWith<RpcError> { Packages.remove(d, "greet") }
    }

    @Test fun `the temp name is made safe`() {
        assertEquals("/tmp/calc.app", Packages.tempPath("calc.app"))
        assertEquals("/tmp/a_b_c.app", Packages.tempPath("a b/c.APP"))
        assertEquals("/tmp/package.app", Packages.tempPath(""))
    }

    @Test fun `a download is checked against the index`() {
        val data = "hello".toByteArray()
        assertEquals(true, Repo.verify("x", data, sha256Hex(data)))
        assertEquals(false, Repo.verify("x", data, ""), "an index with no checksum installs unverified")
        assertFailsWith<DigestMismatch> { Repo.verify("x", data, "0".repeat(64)) }
    }
}
