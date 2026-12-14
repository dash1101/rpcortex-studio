package app.novalabs.rpcstudio.flash

import app.novalabs.rpcstudio.link.RpcError
import app.novalabs.rpcstudio.link.Transport
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

/**
 * The ESP32 ROM loader layer. The golden hex strings were produced by esptool 5.7's own packing
 * (loader.py: struct "<BBHI" header, checksum(), the SLIP write()) for the same arguments, not by
 * this code. The chip model answers as the ROM does and keeps a flash image.
 */
class EspLoaderTest {
    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    private class Chip(val flashSize: Int = 0x100000, var deaf: Int = 0, var failData: Boolean = false) : Transport {
        val flash = ByteArray(flashSize) { 0xff.toByte() }
        val sent = ArrayList<ByteArray>()            // every SLIP frame as written
        private val out = java.util.concurrent.LinkedBlockingQueue<ByteArray>()
        private val buf = java.io.ByteArrayOutputStream()
        var beginOffset = -1L; var expectBlocks = 0; var nextSeq = 0; var ended: Int? = null; var synced = false
        override val name = "chip"
        override fun read(timeoutMs: Long): ByteArray = out.poll(timeoutMs, java.util.concurrent.TimeUnit.MILLISECONDS) ?: ByteArray(0)
        override fun write(data: ByteArray) {
            for (b in data) {
                buf.write(b.toInt())
                if ((b.toInt() and 0xff) == 0xC0 && buf.size() > 1) { frame(buf.toByteArray()); buf.reset() }
            }
        }
        override fun close() {}
        private fun unslip(f: ByteArray): ByteArray {
            val o = java.io.ByteArrayOutputStream(); var esc = false
            for (i in 1 until f.size - 1) { val b = f[i].toInt() and 0xff
                if (esc) { o.write(if (b == 0xDC) 0xC0 else 0xDB); esc = false } else if (b == 0xDB) esc = true else o.write(b) }
            return o.toByteArray()
        }
        private fun reply(op: Int, value: Long, data: ByteArray, status: Int = 0, err: Int = 0) {
            val body = data + byteArrayOf(status.toByte(), err.toByte(), 0, 0)         // status, error, two reserved
            out.put(EspLoader.slip(byteArrayOf(1, op.toByte(), (body.size and 0xff).toByte(), (body.size shr 8).toByte()) + EspLoader.words(value) + body))
        }
        private fun frame(f: ByteArray) {
            sent.add(f)
            if (deaf > 0) { deaf--; return }
            val p = unslip(f)
            check(p[0].toInt() == 0)
            val op = p[1].toInt() and 0xff
            val len = (p[2].toInt() and 0xff) or ((p[3].toInt() and 0xff) shl 8)
            val chk = (p[4].toInt() and 0xff)
            val d = p.copyOfRange(8, 8 + len)
            check(d.size == len)
            fun w(o: Int) = (d[o].toLong() and 0xff) or ((d[o + 1].toLong() and 0xff) shl 8) or ((d[o + 2].toLong() and 0xff) shl 16) or ((d[o + 3].toLong() and 0xff) shl 24)
            when (op) {
                EspLoader.SYNC -> { synced = d.contentEquals(EspLoader.SYNC_DATA) || d.isEmpty(); reply(op, 0x12345678, ByteArray(0)) }
                EspLoader.READ_REG -> reply(op, if (w(0) == 0x40001000L) 0x9 else 0, ByteArray(0))
                EspLoader.GET_SECURITY_INFO -> reply(op, 0, ByteArray(12) + EspLoader.words(9, 0))
                EspLoader.SPI_ATTACH -> { check(len == 8); reply(op, 0, ByteArray(0)) }
                EspLoader.SPI_SET_PARAMS -> { check(len == 24 && w(4) == flashSize.toLong() || w(4) == 16L shl 20); reply(op, 0, ByteArray(0)) }
                EspLoader.FLASH_BEGIN -> {
                    check(len == 20)                                               // the extended form of an S3
                    if (w(12) + w(0) > flashSize) { reply(op, 0, ByteArray(0), 1, 0x08); return }
                    beginOffset = w(12); expectBlocks = w(4).toInt(); nextSeq = 0
                    java.util.Arrays.fill(flash, beginOffset.toInt(), (beginOffset + w(0)).toInt(), 0xff.toByte())
                    reply(op, 0, ByteArray(0))
                }
                EspLoader.FLASH_DATA -> {
                    val block = d.copyOfRange(16, d.size)
                    if (beginOffset < 0 || w(0).toInt() != EspLoader.BLOCK || block.size != EspLoader.BLOCK) { reply(op, 0, ByteArray(0), 1, 0x07); return }
                    if (w(4).toInt() != nextSeq || EspLoader.checksum(block) != chk || failData) { reply(op, 0, ByteArray(0), 1, 0x07); return }
                    block.copyInto(flash, (beginOffset + nextSeq * EspLoader.BLOCK).toInt())
                    nextSeq++
                    reply(op, 0, ByteArray(0))
                }
                EspLoader.FLASH_END -> { ended = w(0).toInt(); reply(op, 0, ByteArray(0)) }
                else -> reply(op, 0, ByteArray(0), 1, 0x05)
            }
        }
    }

    @Test fun requestBytesMatchWhatEsptoolPacks() {
        assertEquals("c00008240000000000070712205555555555555555555555555555555555555555555555555555555555555555c0",
            hex(EspLoader.slip(EspLoader.packet(EspLoader.SYNC, EspLoader.SYNC_DATA))))
        assertEquals("c0000a04000000000000100040c0", hex(EspLoader.slip(EspLoader.packet(EspLoader.READ_REG, EspLoader.words(0x40001000)))))
        assertEquals("c0000d0800000000000000000000000000c0", hex(EspLoader.slip(EspLoader.packet(EspLoader.SPI_ATTACH, EspLoader.words(0, 0)))))
        assertEquals("c0000b1800000000000000000000000001000001000010000000010000ffff0000c0",
            hex(EspLoader.slip(EspLoader.packet(EspLoader.SPI_SET_PARAMS, EspLoader.words(0, 16L shl 20, 65536, 4096, 256, 0xffff)))))
        assertEquals("c00002140000000000d007000002000000000400000000010000000000c0",
            hex(EspLoader.slip(EspLoader.packet(EspLoader.FLASH_BEGIN, EspLoader.words(2000, 2, 0x400, 0x10000, 0)))))
        assertEquals("c0000404000000000000000000c0", hex(EspLoader.slip(EspLoader.packet(EspLoader.FLASH_END, EspLoader.words(0)))))
    }

    @Test fun aDataBlockWithBytesThatNeedEscapingAndItsChecksum() {
        val d = byteArrayOf(0xc0.toByte(), 0xdb.toByte(), 1, 2) + ByteArray(0x400 - 4) { 0xff.toByte() }
        assertEquals(247, EspLoader.checksum(d))
        val s = EspLoader.slip(EspLoader.packet(EspLoader.FLASH_DATA, EspLoader.words(d.size.toLong(), 0, 0, 0) + d, EspLoader.checksum(d)))
        assertEquals(1052, s.size)
        assertTrue(hex(s).startsWith("c000031004f700000000040000000000000000000000000000dbdcdbdd0102ffff"))
    }

    @Test fun syncReadRegAndChipId() {
        val chip = Chip()
        val l = EspLoader(chip)
        assertTrue(l.sync())
        assertEquals(9L, l.readReg(0x40001000))
        assertEquals(EspLoader.CHIP_ID_ESP32S3, l.chipId())
    }

    @Test fun syncRetriesAChipThatIsNotListeningYet() {
        val chip = Chip(deaf = 2)
        assertTrue(EspLoader(chip).sync(attempts = 5))
        val silent = Chip(deaf = 1000)
        assertTrue(!EspLoader(silent).sync(attempts = 2))
    }

    @Test fun writesAnImageInBlocksPadsTheLastAndLeavesTheRestOfTheFlash() {
        val chip = Chip(0x100000)
        java.util.Arrays.fill(chip.flash, 0x00ff00, 0x00ff10, 0x77)             // what is already there outside the image
        val image = ByteArray(2500) { (it * 31 + 3).toByte() }
        var last = 0 to 0
        val l = EspLoader(chip)
        assertTrue(l.sync())
        l.writeFlash(image, 0x10000, 0x100000L, reboot = true) { d, t -> last = d to t }
        assertContentEquals(image, chip.flash.copyOfRange(0x10000, 0x10000 + 2500))
        assertEquals(3, chip.nextSeq); assertEquals(3 to 3, last)
        assertTrue(chip.flash.copyOfRange(0x10000 + 2500, 0x10000 + 3 * 0x400).all { it == 0xff.toByte() }, "padded with 0xff")
        assertEquals(0x77, chip.flash[0xff00].toInt())
        assertEquals(0, chip.ended, "FLASH_END carries 0 to reboot, 1 to stay")
        val stay = Chip(); EspLoader(stay).apply { sync(); writeFlash(ByteArray(10), 0, 0x100000L, reboot = false) }
        assertEquals(1, stay.ended)
    }

    @Test fun theChipsRefusalIsReportedWithItsErrorCode() {
        val chip = Chip(failData = true)
        val l = EspLoader(chip); l.sync()
        val e = assertFailsWith<RpcError> { l.writeFlash(ByteArray(100), 0, 0x100000L) }
        assertTrue(e.message!!.contains("write to the flash") && e.message!!.contains("0x7"), e.message)
        val small = Chip(0x1000); val l2 = EspLoader(small); l2.sync()
        assertFailsWith<RpcError> { l2.writeFlash(ByteArray(0x2000), 0, 0x1000L) }
    }

    @Test fun silenceIsAnErrorThatNamesDownloadMode() {
        val chip = Chip(deaf = 1000)
        val e = assertFailsWith<RpcError> { EspLoader(chip).readReg(0x40001000) }
        assertTrue(e.message!!.contains("download mode"))
    }
}
