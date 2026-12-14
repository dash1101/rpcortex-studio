package app.novalabs.rpcstudio.flash

import app.novalabs.rpcstudio.link.RpcError
import app.novalabs.rpcstudio.link.Transport

/**
 * The ESP32 ROM bootloader's serial protocol (what esptool speaks), for an ESP32-S3 already in its
 * download mode: SLIP-framed requests (direction 0, command, data length, checksum, data) and
 * responses (direction 1, command, length, value, data ending in two status bytes). Written from
 * esptool's loader.py (ESP_CMDS, command(), check_command(), flash_begin/flash_block/flash_finish,
 * flash_set_parameters, flash_spi_attach, sync) and compared byte for byte with what esptool's own
 * code packs (EspLoaderTest).
 *
 * NOT here, and the reason this is a protocol layer and not yet a working flasher: getting the board
 * into download mode. esptool does it by toggling DTR and RTS in a timed sequence (reset.py), and the
 * [Transport] has no control lines; on a board whose USB port is the chip's own (VID 0x303A) the
 * same lines are the CDC SET_CONTROL_LINE_STATE request, and on a CH343 bridge they are a vendor
 * request. Until that exists the board has to be put in download mode by hand (hold BOOT, tap RESET).
 * DEVICE-UNCONFIRMED against a real chip.
 */
class EspLoader(private val t: Transport, private val trace: ((String) -> Unit)? = null) {
    companion object {
        const val FLASH_BEGIN = 0x02; const val FLASH_DATA = 0x03; const val FLASH_END = 0x04
        const val SYNC = 0x08; const val READ_REG = 0x0A; const val SPI_SET_PARAMS = 0x0B; const val SPI_ATTACH = 0x0D
        const val GET_SECURITY_INFO = 0x14
        const val CHECKSUM_MAGIC = 0xEF
        const val BLOCK = 0x400                      // ROM loader's FLASH_WRITE_SIZE
        const val TIMEOUT = 3000L
        const val ERASE_TIMEOUT_PER_MB = 40_000L
        const val CHIP_ID_ESP32S3 = 9

        fun checksum(data: ByteArray, state: Int = CHECKSUM_MAGIC): Int { var s = state; for (b in data) s = s xor (b.toInt() and 0xff); return s }

        private fun le32(v: Long, out: java.io.ByteArrayOutputStream) { for (i in 0 until 4) out.write((v shr (8 * i)).toInt() and 0xff) }
        fun words(vararg v: Long): ByteArray = java.io.ByteArrayOutputStream().also { o -> v.forEach { le32(it, o) } }.toByteArray()

        /** A request packet before SLIP: direction 0, command, data length, checksum, data. */
        fun packet(op: Int, data: ByteArray = ByteArray(0), chk: Int = 0): ByteArray {
            val o = java.io.ByteArrayOutputStream()
            o.write(0); o.write(op); o.write(data.size and 0xff); o.write((data.size shr 8) and 0xff)
            le32(chk.toLong() and 0xffffffffL, o); o.write(data)
            return o.toByteArray()
        }

        fun slip(p: ByteArray): ByteArray {
            val o = java.io.ByteArrayOutputStream()
            o.write(0xC0)
            for (b in p) when (b.toInt() and 0xff) { 0xDB -> { o.write(0xDB); o.write(0xDD) }; 0xC0 -> { o.write(0xDB); o.write(0xDC) }; else -> o.write(b.toInt()) }
            o.write(0xC0)
            return o.toByteArray()
        }

        val SYNC_DATA = byteArrayOf(0x07, 0x07, 0x12, 0x20) + ByteArray(32) { 0x55 }
        fun eraseTimeout(size: Long): Long = maxOf(TIMEOUT, ERASE_TIMEOUT_PER_MB * size / (1 shl 20))
    }

    private var carry = ByteArray(0)

    private fun send(op: Int, data: ByteArray = ByteArray(0), chk: Int = 0) {
        val s = slip(packet(op, data, chk))
        trace?.invoke("-> op %#x, %d bytes".format(op, data.size))
        t.write(s)
    }

    /** The next SLIP frame, unescaped; null when none arrives in [timeoutMs]. */
    private fun frame(timeoutMs: Long): ByteArray? {
        val end = System.nanoTime() + timeoutMs * 1_000_000
        var inFrame = false; var esc = false
        val f = java.io.ByteArrayOutputStream()
        while (true) {
            if (carry.isEmpty()) {
                val left = (end - System.nanoTime()) / 1_000_000
                if (left <= 0) return null
                carry = t.read(minOf(left, 100L))
                continue
            }
            val b = carry[0].toInt() and 0xff
            carry = carry.copyOfRange(1, carry.size)
            when {
                b == 0xC0 -> { if (inFrame && f.size() > 0) return f.toByteArray(); inFrame = true; f.reset(); esc = false }
                !inFrame -> {}
                esc -> { f.write(if (b == 0xDC) 0xC0 else if (b == 0xDD) 0xDB else b); esc = false }
                b == 0xDB -> esc = true
                else -> f.write(b)
            }
        }
    }

    class Reply(val op: Int, val value: Long, val data: ByteArray)

    private fun command(op: Int, data: ByteArray = ByteArray(0), chk: Int = 0, timeoutMs: Long = TIMEOUT): Reply {
        send(op, data, chk)
        repeat(100) {
            val p = frame(timeoutMs) ?: throw RpcError("The ESP32 did not answer (command %#x). Is it in download mode?".format(op))
            if (p.size < 8 || p[0].toInt() != 1) return@repeat
            val got = p[1].toInt() and 0xff
            val v = (p[4].toLong() and 0xff) or ((p[5].toLong() and 0xff) shl 8) or ((p[6].toLong() and 0xff) shl 16) or ((p[7].toLong() and 0xff) shl 24)
            if (got == op) return Reply(got, v, p.copyOfRange(8, p.size))
        }
        throw RpcError("The ESP32's answers did not match the command (%#x).".format(op))
    }

    /** esptool's check_command: the two status bytes follow [respLen] bytes of answer. */
    private fun check(what: String, op: Int, data: ByteArray = ByteArray(0), chk: Int = 0, respLen: Int = 0, timeoutMs: Long = TIMEOUT): Reply {
        val r = command(op, data, chk, timeoutMs)
        if (r.data.size < respLen + 2) {
            if (r.data.isNotEmpty() && r.data[0].toInt() != 0) throw RpcError("Failed to $what (the chip said error %#x).".format(r.data[1].toInt() and 0xff))
            throw RpcError("Failed to $what: only ${r.data.size} bytes of answer.")
        }
        if (r.data[respLen].toInt() != 0) throw RpcError("Failed to $what (the chip said error %#x).".format(r.data[respLen + 1].toInt() and 0xff))
        return r
    }

    /** Wake the loader: SYNC until it answers (esptool tries several times), then drain the extra answers. */
    fun sync(attempts: Int = 7): Boolean {
        repeat(attempts) {
            t.discardInput(); carry = ByteArray(0)
            try {
                command(SYNC, SYNC_DATA, 0, 300)
                repeat(7) { try { command(SYNC, ByteArray(0), 0, 100) } catch (_: RpcError) { } }
                return true
            } catch (_: RpcError) { }
        }
        return false
    }

    fun readReg(addr: Long): Long = check("read target memory", READ_REG, words(addr)).value

    /** The chip id (9 is an ESP32-S3) from GET_SECURITY_INFO: flags(4), crypt count(1), key purposes(7), chip id(4), api(4). */
    fun chipId(): Int {
        val r = check("read the chip's security info", GET_SECURITY_INFO, respLen = 0)
        if (r.data.size < 16) throw RpcError("The chip's security info was too short.")
        return (r.data[12].toInt() and 0xff) or ((r.data[13].toInt() and 0xff) shl 8) or ((r.data[14].toInt() and 0xff) shl 16) or ((r.data[15].toInt() and 0xff) shl 24)
    }

    fun spiAttach() { check("configure SPI flash pins", SPI_ATTACH, words(0, 0)) }

    fun setParams(flashBytes: Long) {
        check("set SPI params", SPI_SET_PARAMS, words(0, flashBytes, 64 * 1024, 4 * 1024, 256, 0xFFFF))
    }

    /** Start a flash write (the ROM erases the region first); returns the number of blocks to send. */
    fun flashBegin(size: Long, offset: Long): Int {
        val blocks = ((size + BLOCK - 1) / BLOCK).toInt()
        // the S3 ROM takes the extended form with an "encrypted" word
        check("enter flash download mode", FLASH_BEGIN, words(size, blocks.toLong(), BLOCK.toLong(), offset, 0), timeoutMs = eraseTimeout(size))
        return blocks
    }

    fun flashBlock(block: ByteArray, seq: Int) {
        require(block.size == BLOCK)
        check("write to the flash after block $seq", FLASH_DATA, words(block.size.toLong(), seq.toLong(), 0, 0) + block, checksum(block))
    }

    fun flashEnd(reboot: Boolean) { check("leave flash download mode", FLASH_END, words(if (reboot) 0 else 1)) }

    /** Write [data] at [offset]: SYNC must have succeeded. The last block is padded with 0xFF. */
    fun writeFlash(data: ByteArray, offset: Long, flashBytes: Long, reboot: Boolean = true, progress: ((Int, Int) -> Unit)? = null) {
        if (offset + data.size > flashBytes) throw RpcError("The image does not fit in the board's flash.")
        spiAttach(); setParams(flashBytes)
        val n = flashBegin(data.size.toLong(), offset)
        for (i in 0 until n) {
            val b = ByteArray(BLOCK) { 0xff.toByte() }
            val from = i * BLOCK
            data.copyInto(b, 0, from, minOf(from + BLOCK, data.size))
            flashBlock(b, i)
            progress?.invoke(i + 1, n)
        }
        flashEnd(reboot)
    }
}
