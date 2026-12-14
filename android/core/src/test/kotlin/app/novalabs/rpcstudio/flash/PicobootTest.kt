package app.novalabs.rpcstudio.flash

import app.novalabs.rpcstudio.link.RpcError
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The PICOBOOT layer against a model of the boot ROM, and its command bytes against the 32-byte
 * layout of picoboot.h (the expected hex below was packed with Python's struct from that header's
 * field order, independently of the Kotlin code).
 */
class PicobootTest {
    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }
    private fun unhex(s: String) = ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    /** The ROM: parses every command strictly, keeps a flash, refuses a write that was not erased first. */
    class Rom(val rp2350: Boolean, size: Int = 0x40000) : BootPipe {
        val flash = ByteArray(size) { 0xff.toByte() }
        val log = ArrayList<String>()
        val cmds = ArrayList<ByteArray>()
        var exclusive = false; var xipOut = false; var rebooted: String? = null
        var corruptWrites = false
        private var status = 0; private var expectOut: Pair<Long, Int>? = null; private var pendingIn: ByteArray? = null
        private var lastToken = 0; private var lastId = 0
        private val erased = HashSet<Long>()
        override fun controlOut(request: Int) { check(request == 0x41); log.add("reset"); status = 0; expectOut = null }
        override fun controlIn(request: Int, length: Int): ByteArray {
            check(request == 0x42 && length == 16)
            return ByteArray(16).also { it[0] = lastToken.toByte(); it[4] = status.toByte(); it[8] = lastId.toByte() }
        }
        private fun fail(code: Int): Nothing { status = code; throw RpcError("stalled") }
        override fun bulkOut(data: ByteArray, timeoutMs: Int) {
            val eo = expectOut
            if (eo != null) {                              // the data stage of a WRITE
                expectOut = null
                if (data.size != eo.second) fail(3)
                val a = eo.first.toInt() - 0x10000000
                if (!xipOut) fail(9)
                if (a % 256 != 0 || data.size % 256 != 0) fail(5)
                for (s in (a / 4096) until ((a + data.size + 4095) / 4096)) if (s.toLong() !in erased) fail(14)
                data.copyInto(flash, a)
                if (corruptWrites) flash[a] = (flash[a].toInt() xor 1).toByte()
                return
            }
            if (data.isEmpty()) { return }                  // the ack of a read
            if (data.size != 32) fail(2)
            fun w(o: Int) = (data[o].toLong() and 0xff) or ((data[o + 1].toLong() and 0xff) shl 8) or ((data[o + 2].toLong() and 0xff) shl 16) or ((data[o + 3].toLong() and 0xff) shl 24)
            if (w(0) != 0x431fd10bL) fail(1)
            cmds.add(data.copyOf())
            lastToken = w(4).toInt(); val id = data[8].toInt() and 0xff; lastId = id
            val size = data[9].toInt() and 0xff; val xfer = w(12).toInt()
            val a0 = w(16); val a1 = w(20)
            status = 0
            when (id) {
                0x01 -> { if (size != 1) fail(2); exclusive = data[16].toInt() != 0; log.add("exclusive ${data[16]}") }
                0x06 -> { if (size != 0) fail(2); xipOut = true; log.add("exit_xip") }
                0x03 -> { if (size != 8) fail(2); if (!xipOut) fail(9); if (a0 % 4096 != 0L || a1 % 4096 != 0L) fail(5)
                    for (s in (a0 - 0x10000000) / 4096 until (a0 - 0x10000000 + a1) / 4096) { erased.add(s); java.util.Arrays.fill(flash, (s * 4096).toInt(), (s * 4096 + 4096).toInt(), 0xff.toByte()) }
                    log.add("erase %x+%x".format(a0, a1)) }
                0x05 -> { if (size != 8 || xfer.toLong() != a1) fail(2); expectOut = a0 to xfer; log.add("write %x+%x".format(a0, a1)) }
                0x84 -> { if (size != 8 || xfer.toLong() != a1) fail(2)
                    val a = (a0 - 0x10000000).toInt(); if (a < 0 || a + xfer > flash.size) fail(4)
                    pendingIn = flash.copyOfRange(a, a + xfer); log.add("read %x+%x".format(a0, a1)) }
                0x8b -> { if (!rp2350) fail(1); if (size != 16) fail(2); pendingIn = ByteArray(xfer); log.add("get_info") }
                0x02 -> { if (rp2350) fail(1); rebooted = "reboot pc=%d sp=%d delay=%d".format(a0, a1, w(24)); log.add(rebooted!!) }
                0x0a -> { if (!rp2350) fail(1); rebooted = "reboot2 flags=%d delay=%d".format(a0, a1); log.add(rebooted!!) }
                else -> fail(1)
            }
        }
        override fun bulkIn(max: Int, timeoutMs: Int): ByteArray {
            val p = pendingIn
            if (p != null) { pendingIn = null; return p }
            return ByteArray(0)                             // the ack of a command with no data in
        }
        override fun close() {}
    }

    @Test fun commandBytesMatchThePicobootHeader() {
        assertEquals("0bd11f4301000000010100000000000001000000000000000000000000000000", hex(Picoboot.command(1, 0x01, 1, 0, ByteArray(16).also { it[0] = 1 })))
        assertEquals("0bd11f4302000000060000000000000000000000000000000000000000000000", hex(Picoboot.command(2, 0x06, 0, 0)))
        assertEquals("0bd11f4303000000030800000000000000000010001000000000000000000000", hex(Picoboot.command(3, 0x03, 8, 0, Picoboot.range(0x10000000, 4096))))
        assertEquals("0bd11f4304000000050800000010000000000010001000000000000000000000", hex(Picoboot.command(4, 0x05, 8, 4096, Picoboot.range(0x10000000, 4096))))
        assertEquals("0bd11f4305000000840800000001000000100010000100000000000000000000", hex(Picoboot.command(5, 0x84, 8, 256, Picoboot.range(0x10001000, 256))))
    }

    @Test fun theBytesTheClientSendsForAWriteSequence() {
        val rom = Rom(true)
        val pb = Picoboot(rom)
        pb.exclusive(1); pb.exitXip(); pb.erase(0x10000000, 4096)
        pb.write(0x10000000, ByteArray(4096) { it.toByte() })
        pb.read(0x10000000, 256)
        // tokens count up from 1, in the order sent
        assertEquals("0bd11f4301000000010100000000000001000000000000000000000000000000", hex(rom.cmds[0]))
        assertEquals("0bd11f4302000000060000000000000000000000000000000000000000000000", hex(rom.cmds[1]))
        assertEquals("0bd11f4303000000030800000000000000000010001000000000000000000000", hex(rom.cmds[2]))
        assertEquals("0bd11f4304000000050800000010000000000010001000000000000000000000", hex(rom.cmds[3]))
        assertEquals("0bd11f4305000000840800000001000000000010000100000000000000000000", hex(rom.cmds[4]))
    }

    @Test fun rebootBytesForBothChips() {
        val a = Rom(false); val b = Rom(true)
        Picoboot(a).apply { detectModel(); reboot() }
        Picoboot(b).apply { detectModel(); reboot() }
        assertEquals("reboot pc=0 sp=0 delay=500", a.rebooted)
        assertEquals("reboot2 flags=0 delay=500", b.rebooted)
        // REBOOT: size 12, delay at args+8; REBOOT2: size 16, flags then delay then two params
        assertEquals("0bd11f43", hex(a.cmds.last()).take(8)); assertEquals("020c", hex(a.cmds.last()).substring(16, 20))
        assertEquals("0a10", hex(b.cmds.last()).substring(16, 20))
        assertEquals("00000000f401000000000000" + "00000000", hex(b.cmds.last()).substring(32))
        assertEquals("0000000000000000f401000000000000", hex(a.cmds.last()).substring(32, 64))
    }

    @Test fun theChipIsToldByGetInfo() {
        assertEquals("RP2350", Picoboot(Rom(true)).detectModel())
        assertEquals("RP2040", Picoboot(Rom(false)).detectModel())
    }

    private fun uf2(chip: Int, vararg blocks: Pair<Long, ByteArray>, flags: Int = 0x2000): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        blocks.forEachIndexed { i, (addr, payload) ->
            val b = java.nio.ByteBuffer.allocate(512).order(java.nio.ByteOrder.LITTLE_ENDIAN)
            b.putInt(Uf2.MAGIC0).putInt(Uf2.MAGIC1).putInt(flags).putInt(addr.toInt()).putInt(payload.size).putInt(i).putInt(blocks.size).putInt(chip)
            b.put(payload); b.position(508); b.putInt(Uf2.MAGIC_END)
            out.write(b.array())
        }
        return out.toByteArray()
    }
    private fun image(base: Long, sectors: Int, seed: Int): Array<Pair<Long, ByteArray>> =
        Array(sectors * 16) { i -> (base + i * 256L) to ByteArray(256) { (it * 7 + i * 13 + seed).toByte() } }

    @Test fun flashesAnImageSectorBySectorVerifiesAndRestarts() {
        val rom = Rom(true)
        val img = image(0x10000000, 3, 5)
        var last = 0 to 0
        PicobootFlasher.flash(rom, uf2(Uf2.RP2350_ARM_S, *img)) { d, t -> last = d to t }
        for ((addr, data) in img) assertContentEquals(data, rom.flash.copyOfRange((addr - 0x10000000).toInt(), (addr - 0x10000000).toInt() + 256))
        assertEquals(3 to 3, last)
        assertEquals(listOf("reset", "get_info", "exclusive 1", "exit_xip"), rom.log.take(4))
        assertTrue(rom.log.contains("erase 10000000+1000") && rom.log.contains("write 10000000+1000"))
        assertEquals("reboot2 flags=0 delay=500", rom.rebooted)
        assertTrue(rom.log.indexOf("erase 10000000+1000") < rom.log.indexOf("write 10000000+1000"))
    }

    @Test fun anImageThatStartsMidSectorKeepsWhatWasAroundIt() {
        val rom = Rom(false)
        for (i in 0 until 4096) rom.flash[0x1000 + i] = 0x5a
        val img = arrayOf(0x10001100L to ByteArray(256) { 1 })
        PicobootFlasher.flash(rom, uf2(Uf2.RP2040, *img))
        assertEquals(0x5a, rom.flash[0x1000].toInt()); assertEquals(1, rom.flash[0x1100].toInt()); assertEquals(0x5a, rom.flash[0x1200].toInt())
        assertEquals("reboot pc=0 sp=0 delay=500", rom.rebooted)
    }

    @Test fun aWrongChipIsRefusedBeforeAnythingIsErased() {
        val rom = Rom(false)
        val e = assertFailsWith<RpcError> { PicobootFlasher.flash(rom, uf2(Uf2.RP2350_ARM_S, *image(0x10000000, 1, 1))) }
        assertTrue(e.message!!.contains("RP2350") && e.message!!.contains("RP2040"), e.message)
        assertTrue(rom.log.none { it.startsWith("erase") || it.startsWith("write") })
        assertEquals(null, rom.rebooted)
    }

    @Test fun aWriteThatDidNotStickIsCaughtByTheReadBack() {
        val rom = Rom(true); rom.corruptWrites = true
        val e = assertFailsWith<RpcError> { PicobootFlasher.flash(rom, uf2(Uf2.RP2350_ARM_S, *image(0x10000000, 1, 1))) }
        assertTrue(e.message!!.contains("does not hold what was written"))
        assertEquals(null, rom.rebooted, "no restart into a bad image")
    }

    @Test fun aRefusedCommandSaysWhyInTheRomsWords() {
        val rom = Rom(true)
        val pb = Picoboot(rom)
        val e = assertFailsWith<RpcError> { pb.write(0x10000000, ByteArray(256)) }     // not erased, and not out of XIP
        assertTrue(e.message!!.contains("invalid state") || e.message!!.contains("modified data"), e.message)
    }

    @Test fun uf2ParsingSkipsOtherFamiliesAndIgnoredBlocksAndRejectsRam() {
        val data = ByteArray(256) { 3 }
        val ok = uf2(Uf2.ABSOLUTE, 0x10000000L to data, 0x10000100L to data)
        val img = Uf2.parse(ok)
        assertEquals(1, img.pieces.size); assertEquals(512, img.pieces[0].data.size); assertEquals(null, img.chip)
        assertEquals("RP2040", Uf2.parse(uf2(Uf2.RP2040, 0x10000000L to data)).chip)
        // the other chip's block, with a chip asked for, is skipped
        val mixed = uf2(Uf2.RP2040, 0x10000000L to data) + uf2(Uf2.RP2350_ARM_S, 0x10000100L to data)
        assertFailsWith<RpcError> { Uf2.parse(mixed) }
        val skipped = Uf2.parse(mixed, "RP2040"); assertEquals(1, skipped.skipped); assertEquals(256, skipped.pieces.single().data.size)
        // an extension tag that tells the ROM to ignore the block
        val ig = uf2(Uf2.ABSOLUTE, 0x10000000L to data, flags = 0x2000 or 0x8000)
        java.nio.ByteBuffer.wrap(ig).order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(32 + 256, Uf2.EXT_IGNORE)
        assertEquals(0, Uf2.parse(ig).pieces.size)
        assertFailsWith<RpcError> { Uf2.parse(uf2(Uf2.RP2040, 0x20000000L to data)) }
        assertFailsWith<RpcError> { Uf2.parse(ByteArray(100)) }
        assertFailsWith<RpcError> { Uf2.parse(ByteArray(512)) }
    }
}
