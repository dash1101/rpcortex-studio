package app.novalabs.rpcstudio.link

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FatAppTest {
    /** A fat file as tools/fatapp.py lays it out: header, one 52-byte entry per slice, then the slices. */
    private fun fat(vararg slices: Pair<String, ByteArray>): ByteArray {
        val table = 8 + slices.size * 52
        var off = (table + 3) / 4 * 4
        val out = ByteBuffer.allocate(off + slices.sumOf { (it.second.size + 3) / 4 * 4 }).order(ByteOrder.LITTLE_ENDIAN)
        out.put("RPCF".toByteArray()); out.putShort(1); out.putShort(slices.size.toShort())
        for ((t, data) in slices) {
            val name = ByteArray(12); t.toByteArray().copyInto(name)
            out.put(name); out.putInt(off); out.putInt(data.size)
            out.put(java.security.MessageDigest.getInstance("SHA-256").digest(data))
            off += (data.size + 3) / 4 * 4
        }
        for ((_, data) in slices) { while (out.position() % 4 != 0) out.put(0); out.put(data) }
        return out.array()
    }

    private val v6 = ByteArray(40) { 6 }
    private val v8 = ByteArray(44) { 8 }

    @Test fun `a fat package is read`() {
        val f = fat("armv6m" to v6, "armv8m" to v8)
        assertTrue(FatApp.isFat(f))
        assertEquals(listOf("armv6m", "armv8m"), FatApp.parse(f).map { it.target })
        assertContentEquals(v8, FatApp.sliceBytes(f, "armv8m"))
    }

    @Test fun `the board gets the slice it runs best, and the note says which`() {
        val f = fat("armv6m" to v6, "armv8m" to v8)
        val (d8, note8) = FatApp.thinFor(f, "x.app", "armv8m")
        assertContentEquals(v8, d8); assertTrue("armv8m build" in note8!!, note8)
        val (d6, _) = FatApp.thinFor(f, "x.app", "armv6m")
        assertContentEquals(v6, d6)
        // armv6m code runs on an armv8m board, so an armv6m-only file still goes
        assertContentEquals(v6, FatApp.thinFor(fat("armv6m" to v6), "y.app", "armv8m").first)
    }

    @Test fun `a file with no build for the board is refused, naming what it has`() {
        val e = assertFailsWith<RpcError> { FatApp.thinFor(fat("armv8m" to v8), "z.app", "armv6m") }
        assertTrue("armv8m" in e.message!! && "armv6m" in e.message!!, e.message)
        assertFailsWith<RpcError> { FatApp.thinFor(fat("armv6m" to v6), "z.app", "xtensa") }
        assertEquals("wasm", FatApp.thinFor(fat("wasm" to byteArrayOf(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), "w.app", "xtensa").second?.let { "wasm" })
    }

    @Test fun `a damaged slice is caught`() {
        val f = fat("armv6m" to v6)
        f[f.size - 1] = 99
        assertFailsWith<RpcError> { FatApp.sliceBytes(f, "armv6m") }
    }

    @Test fun `a thin file goes as it is, and a wasm module is told by its magic`() {
        val thin = "RPCAPP x 1.0\nbody".toByteArray()
        assertContentEquals(thin, FatApp.thinFor(thin, "x.app", "armv8m").first)
        assertEquals("wasm", FatApp.thinTarget(byteArrayOf(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)))
        assertNull(FatApp.thinTarget(thin))
        assertContentEquals(thin, FatApp.thinFor(thin, "x.app", null).first, "with the board unknown the board decides")
    }

    @Test fun `a cut short or malformed header is refused`() {
        assertFailsWith<RpcError> { FatApp.parse("RPCF".toByteArray()) }
        val f = fat("armv6m" to v6)
        f[6] = 9                                   // nine slices
        assertFailsWith<RpcError> { FatApp.parse(f) }
    }
}
