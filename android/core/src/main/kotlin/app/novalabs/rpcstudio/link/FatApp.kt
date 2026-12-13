package app.novalabs.rpcstudio.link

import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Fat packages: one .app file with a build of the same package for each kind of board
 * (tools/fatapp.py in the firmware repository is the reference; web/js/fatapp.js the port this
 * follows). Only the slice the board runs best is sent to it, checked against the SHA-256 the file
 * carries for it, so the board gets a plain package it would have taken on its own.
 *
 * The format (version 1), little-endian:
 *   0  "RPCF"   4  format (1)   6  slice count (1-8)
 *   8  per slice, 52 bytes: target (12, NUL-padded), offset, size, SHA-256 (32)
 */
object FatApp {
    const val FORMAT = 1
    const val MAX_SLICES = 8
    private const val HEAD = 8
    private const val ENTRY = 52

    data class Slice(val target: String, val offset: Int, val size: Int, val sha256: String)

    fun isFat(b: ByteArray): Boolean =
        b.size >= 4 && b[0] == 0x52.toByte() && b[1] == 0x50.toByte() && b[2] == 0x43.toByte() && b[3] == 0x46.toByte()

    /** The slices of a fat file. Throws on anything a device would refuse. */
    fun parse(b: ByteArray): List<Slice> {
        if (b.size < HEAD || !isFat(b)) throw RpcError("not a fat package (no RPCF magic)")
        val v = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        val fmt = v.getShort(4).toInt() and 0xffff; val count = v.getShort(6).toInt() and 0xffff
        if (fmt != FORMAT) throw RpcError("fat package format $fmt; this reads $FORMAT")
        if (count < 1 || count > MAX_SLICES) throw RpcError("fat package with $count slices")
        val table = HEAD + count * ENTRY
        if (b.size < table) throw RpcError("fat package header is cut short")
        val out = ArrayList<Slice>(); val seen = HashSet<String>()
        for (i in 0 until count) {
            val at = HEAD + i * ENTRY
            var target = ""
            var j = 0
            while (j < 12 && b[at + j].toInt() != 0) { target += (b[at + j].toInt() and 0xff).toChar(); j++ }
            val offset = v.getInt(at + 12).toLong() and 0xffffffffL; val size = v.getInt(at + 16).toLong() and 0xffffffffL
            if (target.isEmpty() || !seen.add(target)) throw RpcError("slice $i: missing or repeated target '$target'")
            if (offset % 4 != 0L || offset < table || size == 0L || offset + size > b.size) {
                throw RpcError("slice $target: outside the file")
            }
            val sha = b.copyOfRange(at + 20, at + 52).joinToString("") { "%02x".format(it) }
            out.add(Slice(target, offset.toInt(), size.toInt(), sha))
        }
        return out
    }

    /** The best of [targets] for the board, or null when it runs none of them. */
    fun pick(targets: List<String>, arch: String?): String? {
        var best: String? = null; var score = 0
        for (t in targets) { val r = Repo.rank(t, arch); if (r > score) { best = t; score = r } }
        return best
    }

    /** The slice for [target], a copy of its bytes, checked against its hash. */
    fun sliceBytes(b: ByteArray, target: String): ByteArray {
        val s = parse(b).firstOrNull { it.target == target } ?: throw RpcError("no $target slice")
        val blob = b.copyOfRange(s.offset, s.offset + s.size)
        if (sha256Hex(blob) != s.sha256) throw RpcError("slice $target does not match its SHA-256")
        return blob
    }

    /** A thin package's target: armv6m or armv8m from an .app's RpcAppHeader (flags bits 16-19),
     *  wasm for a module, null when it is neither or cannot be read. */
    fun thinTarget(b: ByteArray): String? {
        if (b.size >= 4 && b[0].toInt() == 0 && b[1].toInt() == 0x61 && b[2].toInt() == 0x73 && b[3].toInt() == 0x6d) return "wasm"
        if (b.size < 52 || b[0] != 0x7f.toByte() || b[1] != 0x45.toByte() || b[2] != 0x4c.toByte() || b[3] != 0x46.toByte()) return null
        try {
            val v = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
            val shoff = v.getInt(0x20)
            val shentsize = v.getShort(0x2e).toInt() and 0xffff; val shnum = v.getShort(0x30).toInt() and 0xffff
            val shstrndx = v.getShort(0x32).toInt() and 0xffff
            if (shstrndx >= shnum) return null
            fun nameOf(i: Int) = v.getInt(shoff + i * shentsize)
            fun off(i: Int) = v.getInt(shoff + i * shentsize + 16)
            fun sz(i: Int) = v.getInt(shoff + i * shentsize + 20)
            val strs = off(shstrndx)
            val want = ".rpc_app_header"
            for (i in 0 until shnum) {
                var name = ""
                var j = strs + nameOf(i)
                while (j < b.size && b[j].toInt() != 0 && name.length <= want.length) { name += (b[j].toInt() and 0xff).toChar(); j++ }
                if (name != want || sz(i) < 48) continue
                if (v.getInt(off(i)) != 0x52504341) return null            // 'RPCA'
                return when ((v.getInt(off(i) + 44) ushr 16) and 0xf) { 0 -> "armv6m"; 1 -> "armv8m"; else -> null }
            }
        } catch (_: IndexOutOfBoundsException) { /* cut short: not one whose header can be read */ }
        return null
    }

    /** What to send for a package file the person picked: the bytes and a note for the log. A fat
     *  package becomes the one slice this board runs best; a thin .app for a processor the board does
     *  not have is refused before anything is sent. With [arch] unknown the file goes as it is. */
    fun thinFor(b: ByteArray, name: String, arch: String?): Pair<ByteArray, String?> {
        if (arch == null) return b to null
        if (isFat(b)) {
            val slices = parse(b)
            val targets = slices.map { it.target }
            val target = pick(targets, arch)
                ?: throw RpcError("$name has no build for this board ($arch): it has ${targets.joinToString(", ")}.")
            val data = sliceBytes(b, target)
            return data to "Sending the $target build from $name (${data.size} of ${b.size} bytes, ${slices.size} builds in the file)."
        }
        val t = thinTarget(b)
        if ((t == "armv6m" || t == "armv8m") && Repo.rank(t, arch) == 0) {
            throw RpcError("$name is built for $t${if (t == "armv8m") " (Pico 2)" else ""}; this board is $arch. Nothing was sent.")
        }
        return b to null
    }
}
