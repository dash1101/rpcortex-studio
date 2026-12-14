package app.novalabs.rpcstudio.flash

import app.novalabs.rpcstudio.link.RpcError

/**
 * What the PICOBOOT interface needs from a USB stack: the two vendor control requests on the
 * interface and bulk transfers on its two endpoints (an Android UsbDeviceConnection, or a test's
 * model of the boot ROM). Every call throws [RpcError] on a failed transfer.
 */
interface BootPipe {
    /** A vendor control transfer OUT to the interface (request 0x41, no data). */
    fun controlOut(request: Int)
    /** A vendor control transfer IN from the interface: [length] bytes. */
    fun controlIn(request: Int, length: Int): ByteArray
    fun bulkOut(data: ByteArray, timeoutMs: Int)
    /** Up to [max] bytes from the IN endpoint; a zero-length packet comes back empty. */
    fun bulkIn(max: Int, timeoutMs: Int): ByteArray
    fun close()
}

/**
 * The PICOBOOT protocol of an RP2040 or RP2350 in BOOTSEL: 32-byte commands on the OUT endpoint, a
 * data stage, a zero-length acknowledgement the other way, and a status read over a control request.
 * Written from sdk boot_picoboot_headers (picoboot.h, picoboot_constants.h) and picotool's
 * picoboot_connection.c. DEVICE-UNCONFIRMED against a real boot ROM: tested against a model of it
 * built from the same headers.
 */
class Picoboot(private val pipe: BootPipe) {
    companion object {
        const val MAGIC = 0x431fd10b
        const val IF_RESET = 0x41; const val IF_CMD_STATUS = 0x42
        const val EXCLUSIVE_ACCESS = 0x01; const val REBOOT = 0x02; const val FLASH_ERASE = 0x03
        const val READ = 0x84; const val WRITE = 0x05; const val EXIT_XIP = 0x06; const val ENTER_CMD_XIP = 0x07
        const val REBOOT2 = 0x0a; const val GET_INFO = 0x8b
        const val GET_INFO_SYS = 1; const val SYS_INFO_CHIP_INFO = 1
        const val REBOOT2_NORMAL = 0x0; const val REBOOT2_BOOTSEL = 0x2
        const val SECTOR = 4096; const val PAGE = 256
        val STATUS = mapOf(0 to "ok", 1 to "unknown command", 2 to "invalid command length", 3 to "invalid transfer length",
            4 to "invalid address", 5 to "bad alignment", 6 to "interleaved write", 7 to "rebooting", 8 to "unknown error",
            9 to "invalid state", 10 to "not permitted", 11 to "invalid argument", 12 to "buffer too small",
            13 to "precondition not met", 14 to "modified data", 15 to "invalid data", 16 to "not found", 17 to "unsupported modification")

        private fun le32(v: Long, out: ByteArray, o: Int) { for (i in 0 until 4) out[o + i] = (v shr (8 * i)).toByte() }

        /** The 32 bytes of a command (picoboot_cmd): magic, token, id, args size, transfer length, 16 args. */
        fun command(token: Int, id: Int, argSize: Int, transfer: Int, args: ByteArray = ByteArray(16)): ByteArray {
            val b = ByteArray(32)
            le32(MAGIC.toLong(), b, 0); le32(token.toLong(), b, 4)
            b[8] = id.toByte(); b[9] = argSize.toByte()
            le32(transfer.toLong(), b, 12)
            args.copyInto(b, 16)
            return b
        }

        fun range(addr: Long, size: Long): ByteArray = ByteArray(16).also { le32(addr, it, 0); le32(size, it, 4) }
    }

    private var token = 1
    var model: String? = null; private set

    private fun cmd(id: Int, argSize: Int, transfer: Int, args: ByteArray = ByteArray(16), out: ByteArray? = null, inLen: Int = 0): ByteArray {
        pipe.bulkOut(command(token++, id, argSize, transfer, args), 3000)
        var got = ByteArray(0)
        if (transfer != 0) {
            if (id and 0x80 != 0) {
                got = pipe.bulkIn(inLen, 10_000)
                if (got.size != inLen) throw RpcError("The board sent ${got.size} of $inLen bytes.")
            } else pipe.bulkOut(out!!, 10_000)
        }
        // the acknowledgement travels the other way, empty
        if (id and 0x80 != 0) pipe.bulkOut(ByteArray(0), 10_000) else {
            val ack = pipe.bulkIn(64, 10_000)
            if (ack.isNotEmpty()) throw RpcError("The board answered a command with data it did not ask for.")
        }
        return got
    }

    /** Un-stall the endpoints and forget any half-done command. */
    fun reset() = pipe.controlOut(IF_RESET)

    /** The status of the last command: (token, status code, command id, in progress). */
    fun status(): IntArray {
        val s = pipe.controlIn(IF_CMD_STATUS, 16)
        if (s.size != 16) throw RpcError("The board's status answer was ${s.size} bytes, not 16.")
        fun w(o: Int) = (s[o].toInt() and 0xff) or ((s[o + 1].toInt() and 0xff) shl 8) or ((s[o + 2].toInt() and 0xff) shl 16) or ((s[o + 3].toInt() and 0xff) shl 24)
        return intArrayOf(w(0), w(4), s[8].toInt() and 0xff, s[9].toInt() and 0xff)
    }

    /** Run a command and, when it fails, say why in the ROM's own words. */
    private fun <T> step(what: String, fn: () -> T): T = try { fn() } catch (e: RpcError) {
        val why = try { val st = status(); STATUS[st[1]] ?: "status ${st[1]}" } catch (_: Exception) { null }
        throw RpcError("$what failed" + (why?.let { " ($it)" } ?: "") + ": " + (e.message ?: ""))
    }

    fun exclusive(level: Int = 1) = step("taking exclusive access") { cmd(EXCLUSIVE_ACCESS, 1, 0, ByteArray(16).also { it[0] = level.toByte() }) }
    fun exitXip() = step("leaving execute-in-place") { cmd(EXIT_XIP, 0, 0) }
    fun erase(addr: Long, size: Long) = step("erasing %#x".format(addr)) { cmd(FLASH_ERASE, 8, 0, range(addr, size)) }
    fun write(addr: Long, data: ByteArray) = step("writing %#x".format(addr)) { cmd(WRITE, 8, data.size, range(addr, data.size.toLong()), out = data) }
    fun read(addr: Long, len: Int): ByteArray = step("reading %#x".format(addr)) { cmd(READ, 8, len, range(addr, len.toLong()), inLen = len) }

    /** RP2350 answers GET_INFO and RP2040 does not (its ROM stalls it): the way picotool tells them apart. */
    fun detectModel(): String {
        val args = ByteArray(16); args[0] = GET_INFO_SYS.toByte(); le32(SYS_INFO_CHIP_INFO.toLong(), args, 4)
        val m = try { cmd(GET_INFO, 16, 256, args, inLen = 256); "RP2350" } catch (e: RpcError) { reset(); "RP2040" }
        model = m
        return m
    }

    /** Restart into the new image. RP2040 uses REBOOT, RP2350 REBOOT2 (normal boot), 500 ms after the command. */
    fun reboot(delayMs: Int = 500) {
        val m = model ?: detectModel()
        if (m == "RP2040") {
            val a = ByteArray(16); le32(0, a, 0); le32(0, a, 4); le32(delayMs.toLong(), a, 8)
            step("restarting") { cmd(REBOOT, 12, 0, a) }
        } else {
            val a = ByteArray(16); le32(REBOOT2_NORMAL.toLong(), a, 0); le32(delayMs.toLong(), a, 4)
            step("restarting") { cmd(REBOOT2, 16, 0, a) }
        }
    }
}

/**
 * Write a UF2 image to a board in BOOTSEL: sector by sector, erase then write, then read the sector
 * back and compare, then restart. The image is put where it says; nothing else on the flash is
 * touched except what a sector's untouched remainder holds (kept, read first).
 */
object PicobootFlasher {
    fun flash(pipe: BootPipe, uf2: ByteArray, verify: Boolean = true, progress: ((Int, Int) -> Unit)? = null): Uf2.Image {
        val pb = Picoboot(pipe)
        pb.reset()
        val model = pb.detectModel()
        val image = Uf2.parse(uf2)
        if (image.chip != null && image.chip != model)
            throw RpcError("This image is for an ${image.chip}; the board in BOOTSEL is an $model. Nothing was written.")
        if (image.pieces.isEmpty()) throw RpcError("The image holds nothing to write.")
        pb.exclusive(1)
        pb.exitXip()
        // whole sectors: the first and last of a piece keep what the flash holds around the image
        val sectors = java.util.TreeMap<Long, ByteArray>()
        for (p in image.pieces) {
            var a = p.address
            val end = p.address + p.data.size
            while (a < end) {
                val base = a and (Picoboot.SECTOR - 1).toLong().inv()
                val s = sectors.getOrPut(base) { ByteArray(Picoboot.SECTOR) { 0xff.toByte() } }
                val n = minOf(end - a, base + Picoboot.SECTOR - a).toInt()
                p.data.copyInto(s, (a - base).toInt(), (a - p.address).toInt(), (a - p.address).toInt() + n)
                a += n
            }
        }
        // a sector only partly covered keeps what was there
        for ((base, buf) in sectors) {
            val covered = BooleanArray(Picoboot.SECTOR)
            for (p in image.pieces) {
                val lo = maxOf(p.address, base); val hi = minOf(p.address + p.data.size, base + Picoboot.SECTOR)
                for (x in lo until hi) covered[(x - base).toInt()] = true
            }
            if (covered.any { !it }) {
                val old = pb.read(base, Picoboot.SECTOR)
                for (i in 0 until Picoboot.SECTOR) if (!covered[i]) buf[i] = old[i]
            }
        }
        var done = 0
        for ((base, buf) in sectors) {
            pb.erase(base, Picoboot.SECTOR.toLong())
            pb.write(base, buf)
            if (verify && !pb.read(base, Picoboot.SECTOR).contentEquals(buf))
                throw RpcError("The flash at %#x does not hold what was written. Nothing more was written; try again, or use another cable.".format(base))
            progress?.invoke(++done, sectors.size)
        }
        pb.reboot()
        return image
    }
}
