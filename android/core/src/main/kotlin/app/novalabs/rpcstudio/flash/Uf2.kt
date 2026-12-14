package app.novalabs.rpcstudio.flash

import app.novalabs.rpcstudio.link.RpcError

/**
 * A UF2 image as the RP2040 and RP2350 boot ROMs read it (sdk boot_uf2_headers/uf2.h): 512-byte
 * blocks, each carrying up to 476 bytes for one target address. [parse] returns the pieces to write
 * to flash, with the blocks the ROM itself ignores left out, and which chip the image is for.
 */
object Uf2 {
    const val MAGIC0 = 0x0A324655; const val MAGIC1 = 0x9E5D5157.toInt(); const val MAGIC_END = 0x0AB16F30
    const val FLAG_NOT_MAIN_FLASH = 0x1; const val FLAG_FAMILY = 0x2000; const val FLAG_EXTENSION = 0x8000
    const val RP2040 = 0xE48BFF56.toInt(); const val ABSOLUTE = 0xE48BFF57.toInt(); const val DATA = 0xE48BFF58.toInt()
    const val RP2350_ARM_S = 0xE48BFF59.toInt(); const val RP2350_RISCV = 0xE48BFF5A.toInt(); const val RP2350_ARM_NS = 0xE48BFF5B.toInt()
    /** An extension tag (type 0x9957e3, length 4) that tells the ROM to skip a block. */
    const val EXT_IGNORE = 0x9957E304.toInt()
    const val XIP_BASE = 0x10000000L

    class Piece(val address: Long, val data: ByteArray)
    class Image(val pieces: List<Piece>, val chip: String?, val blocks: Int, val skipped: Int)

    private fun le(d: ByteArray, o: Int): Int =
        (d[o].toInt() and 0xff) or ((d[o + 1].toInt() and 0xff) shl 8) or ((d[o + 2].toInt() and 0xff) shl 16) or ((d[o + 3].toInt() and 0xff) shl 24)

    fun chipOf(family: Int): String? = when (family) {
        RP2040 -> "RP2040"
        RP2350_ARM_S, RP2350_RISCV, RP2350_ARM_NS -> "RP2350"
        else -> null
    }

    /**
     * The flash pieces of [data], contiguous blocks merged. Throws when the file is not a UF2, when a
     * block would not land in flash, or when it mixes chips. Blocks of another family than [chip] (when
     * given) and blocks the ROM ignores are skipped, as the mass-storage loader skips them.
     */
    fun parse(data: ByteArray, chip: String? = null): Image {
        if (data.size < 512 || data.size % 512 != 0) throw RpcError("This is not a UF2 image (its size is not a whole number of 512-byte blocks).")
        val pieces = ArrayList<Piece>()
        val chips = LinkedHashSet<String>()
        var skipped = 0
        var cur: Long = -1; var buf = java.io.ByteArrayOutputStream(); var start = 0L
        fun flush() { if (cur >= 0) { pieces.add(Piece(start, buf.toByteArray())); buf = java.io.ByteArrayOutputStream(); cur = -1 } }
        for (n in 0 until data.size / 512) {
            val o = n * 512
            if (le(data, o) != MAGIC0 || le(data, o + 4) != MAGIC1 || le(data, o + 508) != MAGIC_END)
                throw RpcError("This is not a UF2 image (block $n has no UF2 marker).")
            val flags = le(data, o + 8); val addr = le(data, o + 12).toLong() and 0xffffffffL
            val size = le(data, o + 16); val family = le(data, o + 28)
            if (size < 0 || size > 476) throw RpcError("UF2 block $n has a bad payload size ($size).")
            if (flags and FLAG_FAMILY != 0) {
                val c = chipOf(family)
                if (c == null && family != ABSOLUTE && family != DATA) { skipped++; continue }     // another platform's block
                if (c != null && chip != null && c != chip) { skipped++; continue }
                if (c != null) chips.add(c)
            }
            if (flags and FLAG_EXTENSION != 0 && ignored(data, o + 32 + size)) { skipped++; continue }
            if (flags and FLAG_NOT_MAIN_FLASH != 0) { skipped++; continue }
            if (addr < XIP_BASE || addr + size > XIP_BASE + 0x1000000L) throw RpcError("UF2 block $n is for address %#x, which is not in the board's flash.".format(addr))
            if (cur >= 0 && addr != cur) flush()
            if (cur < 0) { start = addr; cur = addr }
            buf.write(data, o + 32, size); cur += size
        }
        flush()
        if (chips.size > 1) throw RpcError("The UF2 image mixes RP2040 and RP2350 blocks.")
        return Image(pieces, chips.firstOrNull(), data.size / 512, skipped)
    }

    private fun ignored(d: ByteArray, from: Int): Boolean {
        var o = from
        while (o + 4 <= 508) {
            val tag = le(d, o)
            if (tag == 0) return false
            if (tag == EXT_IGNORE) return true
            val len = (tag and 0xff).coerceAtLeast(4)
            o += (len + 3) and 3.inv()
        }
        return false
    }
}
