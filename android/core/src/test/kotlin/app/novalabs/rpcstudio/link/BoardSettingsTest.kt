package app.novalabs.rpcstudio.link

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class BoardSettingsTest {
    private val opened = ArrayList<MockTransport>()
    private fun board(opts: String = """{"fw": true}"""): Pair<Device, MockTransport> {
        val t = MockTransport(opts).also { opened.add(it) }
        return Device(t, timing = Timing.fast(), sudoPassword = { "rootpw" }).connect() to t
    }
    @AfterTest fun closeAll() { opened.forEach { it.close() } }
    private fun row(key: String) = BoardSettings.rows.first { it.key == key }

    // --- readers, on the shapes the firmware prints -------------------------------------------

    @Test fun `wifi status`() {
        val up = BoardSettings.parseWifi("  Radio  : on\n  Link   : \u001b[96mconnected\u001b[0m\n  Network: home\n" +
            "  Signal : \u001b[96m▂▄▆█\u001b[0m  -48 dBm  (excellent)\n  Address: 192.168.1.42\n  Gateway: 192.168.1.1\n  Netmask: 255.255.255.0\n")
        assertTrue(up.radio && up.connected); assertEquals("home", up.network); assertEquals(-48, up.dbm)
        assertEquals("192.168.1.42", up.address)
        val off = BoardSettings.parseWifi("  Radio  : \u001b[90moff\u001b[0m\n  Use 'wifi scan' or 'wifi connect <ssid>' to bring it up.\n")
        assertTrue(!off.radio && !off.connected); assertNull(off.address)
    }

    @Test fun `wifi scan rows, a name with spaces, strongest first`() {
        val rows = BoardSettings.parseScan(
            "\n  SIGNAL dBm    CH  SECURITY    SSID\n  ------------------------------------------------------\n" +
            "  \u001b[96m▂▄__\u001b[0m   -68      6  WPA2        \u001b[96mmy home network\u001b[0m\n" +
            "  \u001b[96m▂▄▆█\u001b[0m   -45     11  WPA/WPA2    \u001b[96mfast\u001b[0m\n" +
            "  \u001b[96m____\u001b[0m   -88      1  open        \u001b[96mcafe\u001b[0m\n\n  3 network(s) found.\n")
        assertEquals(listOf("fast", "my home network", "cafe"), rows.map { it.ssid })
        assertEquals(listOf(11, 6, 1), rows.map { it.channel })
        assertTrue(rows.last().open && !rows.first().open)
    }

    @Test fun `saved networks`() {
        val s = BoardSettings.parseSaved("[i] Saved networks:\n  home                            active\n  office\n")
        assertEquals(listOf("home" to true, "office" to false), s.map { it.ssid to it.active })
        assertEquals(emptyList(), BoardSettings.parseSaved("  (no saved networks)\n"))
    }

    @Test fun `net status, ssh status, update channel`() {
        val n = BoardSettings.parseNet("[i] Network configuration\n  Mode      DHCP\n  Address   10.0.0.9\n  Netmask   255.255.255.0\n  Gateway   10.0.0.1\n  DNS       1.1.1.1, 9.9.9.9\n")
        assertTrue(n.dhcp); assertEquals("10.0.0.9", n.address); assertEquals(listOf("1.1.1.1", "9.9.9.9"), n.dns)
        val off = BoardSettings.parseNet("  Mode      static\n  Address   (not connected)\n  DNS       (none)\n")
        assertTrue(!off.dhcp); assertNull(off.address); assertEquals(emptyList(), off.dns)
        assertEquals(BoardSettings.Ssh(true, 2222, "1 of 2"), BoardSettings.parseSsh("[@] ssh Server on, port 2222, 1 of 2 sessions in use.\n"))
        assertTrue(!BoardSettings.parseSsh("[i] ssh Server off.\n").on)
        assertEquals(BoardSettings.Channel("stable", true), BoardSettings.parseChannel("  Channel  stable  (this image's default)\n  stable   milestone\n"))
        assertEquals(BoardSettings.Channel("rolling", false), BoardSettings.parseChannel("  Channel  rolling\n"))
    }

    // --- the panel's rows ----------------------------------------------------------------------

    @Test fun `rows are the panel's, with the board's own scrollback default`() {
        assertEquals(15, BoardSettings.rows.size)
        assertEquals("0", BoardSettings.scrollbackDefault("pico_w")); assertEquals("4", BoardSettings.scrollbackDefault("pico"))
        assertEquals("16", BoardSettings.scrollbackDefault("pico2_w"))
    }

    @Test fun `values are checked before they are sent`() {
        assertEquals("true", BoardSettings.check(row("Shell.Color"), " true "))
        assertFailsWith<RpcError> { BoardSettings.check(row("Shell.Color"), "yes") }
        assertEquals("-5", BoardSettings.check(row("System.TZ_Offset"), "-5"))
        assertFailsWith<RpcError> { BoardSettings.check(row("System.TZ_Offset"), "15") }
        assertFailsWith<RpcError> { BoardSettings.check(row("Tabs.Scrollback"), "65") }
        assertFailsWith<RpcError> { BoardSettings.check(row("Shell.History"), "lots") }
        assertFailsWith<RpcError> { BoardSettings.check(row("Tabs.Prefix"), "ab") }
        assertFailsWith<RpcError> { BoardSettings.check(row("System.Owner"), "x".repeat(97)) }
        assertFailsWith<RpcError> { BoardSettings.check(row("System.Owner"), "a\u0007b") }
    }

    // --- against the mock board -----------------------------------------------------------------

    @Test fun `all rows are read in one go, with defaults where unset`() {
        val (d, _) = board()
        val v = BoardSettings.readAll(d)
        assertEquals("vela", v["System.Device_ID"]); assertEquals("true", v["Shell.Color"])
        assertEquals("50", v["Shell.History"], "unset: the panel's default")
        assertEquals("16", v["Tabs.Scrollback"], "unset: the board's own default (a Pico 2 W)")
        assertEquals(15, v.size)
    }

    @Test fun `a row is changed with reg set, text with spaces kept whole`() {
        val (d, t) = board()
        BoardSettings.write(d, row("Shell.History"), "120")
        BoardSettings.write(d, row("System.Owner"), "Ada Lovelace")
        BoardSettings.write(d, row("Shell.Color"), "false")
        assertEquals("120", BoardSettings.readAll(d)["Shell.History"])
        assertEquals("Ada Lovelace", BoardSettings.readAll(d)["System.Owner"])
        d.close()
        assertTrue("\"Shell.History\", \"120\"" in t.state && "\"System.Owner\", \"Ada Lovelace\"" in t.state, t.state)
    }

    @Test fun `rows with a command of their own use it, not reg`() {
        val (d, t) = board()
        BoardSettings.write(d, row("WiFi.Auto"), "true")
        BoardSettings.write(d, row("Swap.Auto"), "false")
        assertEquals("true", BoardSettings.readAll(d)["WiFi.Auto"])
        d.close()
        assertTrue("reg_writes\": [[\"WiFi" !in t.state && "Swap" !in t.state.substringAfter("reg_writes"), t.state)
    }

    @Test fun `a refused change is the board's own words, and a bad value never leaves the phone`() {
        val (d, t) = board()
        assertFailsWith<RpcError> { BoardSettings.write(d, row("Shell.History"), "-3") }
        d.close()
        assertTrue("\"Shell.History\"" !in t.state.substringAfter("reg_writes"), t.state)
    }

    @Test fun `wifi, a saved network is joined, one the board has no password for is explained`() {
        val (d, t) = board()
        assertTrue(BoardSettings.readWifi(d).connected)
        assertEquals(listOf("home", "office"), BoardSettings.saved(d).map { it.ssid })
        assertEquals(3, BoardSettings.scan(d).size)
        BoardSettings.join(d, "office")
        assertEquals("office", BoardSettings.readWifi(d).network)
        val e = assertFailsWith<RpcError> { BoardSettings.join(d, "cafe") }
        assertTrue("wifi add" in e.message!!, e.message)
        BoardSettings.forget(d, "office")
        assertEquals(listOf("home"), BoardSettings.saved(d).map { it.ssid })
        BoardSettings.disconnect(d)
        assertTrue(!BoardSettings.readWifi(d).connected)
        d.close()
        assertTrue("\"joined\": [\"office\"]" in t.state, t.state)
    }

    @Test fun `address, static and back, and a typo is caught on the phone`() {
        val (d, _) = board()
        BoardSettings.setStatic(d, "10.1.1.50", "255.255.255.0", "10.1.1.1")
        val n = BoardSettings.readNet(d)
        assertTrue(!n.dhcp); assertEquals("10.1.1.50", n.address)
        BoardSettings.setDhcp(d)
        assertTrue(BoardSettings.readNet(d).dhcp)
        assertFailsWith<RpcError> { BoardSettings.setStatic(d, "10.1.1.500", "255.255.255.0", "10.1.1.1") }
        assertFailsWith<RpcError> { BoardSettings.setDns(d, "dns.example") }
    }

    @Test fun `the SSH server is switched with sudo, and the channel too`() {
        val (d, _) = board()
        assertTrue(BoardSettings.readSsh(d).on)
        BoardSettings.setSsh(d, false)
        assertTrue(!BoardSettings.readSsh(d).on)
        BoardSettings.setSsh(d, true)
        BoardSettings.setSshPort(d, 2222)
        assertEquals(2222, BoardSettings.readSsh(d).port)
        assertFailsWith<RpcError> { BoardSettings.setSshPort(d, 70000) }
        assertEquals(BoardSettings.Channel("stable", true), BoardSettings.readChannel(d))
        BoardSettings.setChannel(d, "rolling")
        assertEquals(BoardSettings.Channel("rolling", false), BoardSettings.readChannel(d))
        assertFailsWith<RpcError> { BoardSettings.setChannel(d, "nightly") }
    }

    @Test fun `turning SSH off over SSH ends the session, and the phone says so first`() {
        assertTrue(BoardSettings.endsThisSession(overSsh = true, turningOff = true))
        assertTrue(!BoardSettings.endsThisSession(overSsh = false, turningOff = true))
        assertTrue(!BoardSettings.endsThisSession(overSsh = true, turningOff = false))
    }
}
