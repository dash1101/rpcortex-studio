package app.novalabs.rpcstudio.link

import app.novalabs.rpcstudio.link.PkgCompat.Code
import app.novalabs.rpcstudio.link.PkgCompat.Verdict
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Can this board run a package the index lists? The same cases as the firmware's own test
 * (os/host/pkgcompat_test.cpp) and the desktop app's port of them (web/test/pkgcompat.test.js), in
 * the same order, so the phone, the page and `pkg` cannot disagree; then the app's use of them:
 * reasons, the plan, the board's features.
 */
class PkgCompatTest {
    private fun entry(abi: String, minos: String, needs: String) =
        RepoEntry(name = "pkg", ver = "1.0", abi = abi, minos = minos, needs = needs)
    private val here = PkgCompat.Host("2.0.1123", 1, 37, "wifi bluetooth btclassic btaudio ssh tunnel sd peripherals tabs")
    private val bare = PkgCompat.Host("2.0.1123", 1, 37, "sd")
    private fun code(e: RepoEntry?, host: PkgCompat.Host?, base: Boolean = true) = PkgCompat.check(e, base, host).code

    @Test fun `minos`() {
        assertEquals(Code.OK, code(entry("1.37", "", ""), here), "no requirements: runs")
        assertEquals(Code.OK, code(entry("1.37", "2.0.1123", ""), here), "minos equal to this build: runs")
        assertEquals(Code.OK, code(entry("1.37", "2.0.1000", ""), here), "minos older: runs")
        assertEquals(Verdict(Code.NEEDS_OS, "2.0.1130"), PkgCompat.check(entry("1.37", "2.0.1130", ""), true, here),
                     "minos newer: refused, and names the version")
        assertEquals(Code.NEEDS_OS, code(entry("1.37", "2.1", ""), here), "minos 2.1 on 2.0.x: refused")
        assertEquals(Code.OK, code(entry("1.37", "2.0", ""), here), "minos 2.0 on 2.0.1123: runs")
    }

    @Test fun `abi`() {
        assertEquals(Code.OK, code(entry("1.31", "", ""), here), "older minor: runs")
        assertEquals(Code.OK, code(entry("1.37", "", ""), here), "the same minor: runs")
        assertEquals(Verdict(Code.NEEDS_API, "1.38"), PkgCompat.check(entry("1.38", "", ""), true, here), "newer minor: refused, and names it")
        assertEquals(Code.NEEDS_API, code(entry("2.0", "", ""), here), "another major: refused")
        // The number describes the entry's own url; another build in `builds` is checked by the loader.
        assertEquals(Code.OK, code(entry("1.38", "", ""), here, base = false), "abi ignored for another build")
        assertEquals(Code.OK, code(entry("rpc 1.0", "", ""), here), "a WebAssembly entry's abi is not the loader's")
        assertEquals(PkgCompat.Abi(1, 37), PkgCompat.parseAbi("1.37"), "parse 1.37")
        for (bad in listOf("1.", "1.3x", "", ".3", "rpc 1.0", "1", "1.2.3", "10000.1", "1.10000", " 1.2")) {
            assertNull(PkgCompat.parseAbi(bad), "parse refuses '$bad'")
        }
        assertEquals(PkgCompat.Abi(9999, 9999), PkgCompat.parseAbi("9999.9999"), "the largest it holds")
    }

    @Test fun `needs`() {
        assertEquals(Code.OK, code(entry("1.37", "", "tunnel"), here), "needs a feature the image has")
        assertEquals(Verdict(Code.NEEDS_FEATURE, "tunnel"), PkgCompat.check(entry("1.37", "", "tunnel"), true, bare),
                     "needs a feature the image lacks: names it")
        assertEquals(Verdict(Code.NEEDS_FEATURE, "tabs"), PkgCompat.check(entry("1.37", "", "sd,tabs"), true, bare), "the first missing of several")
        assertEquals(Code.NEEDS_FEATURE, code(entry("1.37", "", "tab"), here), "a prefix of a feature is not the feature")
        assertEquals(Code.OK, code(entry("1.37", "", "tabs"), PkgCompat.Host("2.0.1123", 1, 37, "sd,tabs")), "a comma-separated feature list")
        // The OS version is checked first: updating the firmware is the one fix that may bring the feature too.
        assertEquals(Code.NEEDS_OS, code(entry("1.37", "2.0.1130", "tunnel"), bare), "minos reported before needs")
        assertEquals(Code.NEEDS_FEATURE, code(entry("1.37", "", "sd tabs"), bare), "a space-separated needs")
        assertEquals(Code.OK, code(entry("1.37", "", "sd,tabs"), PkgCompat.Host("2.0.1123", 1, 37, listOf("sd", "tabs"))), "features as a list")
    }

    @Test fun `what the board has not said is not guessed`() {
        val blind = PkgCompat.Host(null, null, null, null as List<String>?)
        assertEquals(Code.OK, code(entry("1.99", "9.9.9", "anything"), blind), "nothing known: nothing refused")
        assertEquals(Code.OK, code(entry("1.99", "", ""), PkgCompat.Host("2.0.1123", null, null, listOf("sd"))), "the API unknown: the abi is not checked")
        assertEquals(Code.NEEDS_OS, code(entry("1.37", "2.0.1130", ""), PkgCompat.Host("2.0.1123", 1, 37, null as List<String>?)), "the rest still is")
        assertEquals(Code.OK, code(null, here), "no entry")
        assertEquals(Code.OK, code(entry("1.99", "", ""), null), "no host")
    }

    @Test fun `the index, new keys read and nothing else changed`() {
        val idx = """{"name":"R","format":3,"packages":[
            {"name":"a","ver":"1.0","url":"a.app","sha256":"${"0".repeat(64)}","abi":"1.37","minos":"2.0.1130",
             "needs":"tunnel,tabs","size":10,"builds":"armv8m:${"1".repeat(64)}:12","replaces":"x,y"},
            {"name":"b","ver":"2.0","url":"b.app","later":"a value","count":12345,"abi":"1.31"}]}"""
        val (a, b) = Repo.parseIndex(idx, "https://example.invalid/r/index.json")
        assertEquals(listOf("2.0.1130", "tunnel,tabs", "x,y"), listOf(a.minos, a.needs, a.replaces), "minos, needs and replaces read")
        assertEquals(listOf("1.0", 10L, "1.37", true), listOf(a.ver, a.size, a.abi, a.builds.startsWith("armv8m:")), "the other fields unchanged beside them")
        assertEquals("https://example.invalid/r/a.app", a.url, "urls resolve against the index")
        assertEquals(listOf("b", "2.0", "1.31", "", "", ""), listOf(b.name, b.ver, b.abi, b.minos, b.needs, b.replaces), "an unknown key skipped, the entry intact")
    }

    @Test fun `the board's features, from ver`() {
        assertEquals(listOf("wifi", "ssh", "sd"), PkgCompat.parseFeatures("RPCortex v2.0.1123  (Vela II)\nCommit: abc\nFeatures: wifi ssh sd\n"))
        assertEquals(listOf("wifi", "ssh"), PkgCompat.parseFeatures("Features: wifi ssh  (custom image: nobt)\n"), "a custom image's note dropped")
        assertEquals(emptyList(), PkgCompat.parseFeatures("Features: none\n"), "none is empty")
        assertEquals(listOf("wifi"), PkgCompat.parseFeatures("\u001b[36mFeatures:\u001b[0m wifi\r\n"), "colour codes and CRLF")
        assertNull(PkgCompat.parseFeatures("RPCortex v2.0.640\nno such line\n"), "firmware that does not say")
        assertNull(PkgCompat.parseFeatures(""))
    }

    @Test fun `the words said for each refusal, as pkg says them`() {
        val e = RepoEntry(name = "tailnet", ver = "0.2")
        assertEquals("needs RPCortex 2.0.1130", PkgCompat.tag(Verdict(Code.NEEDS_OS, "2.0.1130")))
        assertEquals("needs newer firmware", PkgCompat.tag(Verdict(Code.NEEDS_API, "1.38")))
        assertEquals("needs the tunnel feature", PkgCompat.tag(Verdict(Code.NEEDS_FEATURE, "tunnel")))
        assertEquals("", PkgCompat.tag(Verdict(Code.OK)))
        assertTrue("needs RPCortex 2.0.1130 or later; this board runs 2.0.1123" in PkgCompat.explain(e, Verdict(Code.NEEDS_OS, "2.0.1130"), here))
        assertTrue("package API 1.38; this firmware has 1.37" in PkgCompat.explain(e, Verdict(Code.NEEDS_API, "1.38"), here))
        assertTrue("sudo features add tunnel" in PkgCompat.explain(e, Verdict(Code.NEEDS_FEATURE, "tunnel"), bare), "the way to get it")
        val esp = PkgCompat.explain(e, Verdict(Code.NEEDS_FEATURE, "tunnel"), bare, esp = true)
        assertTrue("No ESP32-S3 image has it yet" in esp && "features add" !in esp, "no features add on the ESP32-S3")
    }

    private fun idx(vararg e: RepoEntry) = e.toList()

    @Test fun `the page's reasons, processor first, then the firmware`() {
        val sha = "1".repeat(64)
        val index = idx(
            RepoEntry("calc", "1.2", url = "calc.app", arch = "armv6m", abi = "1.29", builds = "armv8m:$sha:10"),
            RepoEntry("novad1", "1.8.1", url = "novad1.app", arch = "armv8m", abi = "1.37"),
            RepoEntry("tailnet", "0.2", url = "tailnet.app", arch = "armv8m", abi = "1.37", needs = "tunnel"),
            RepoEntry("newer", "1.0", url = "newer.app", arch = "armv6m", abi = "1.37", minos = "2.0.1300"),
            RepoEntry("hello", "1.0", url = "hello.app", arch = "wasm", abi = "rpc 1.0"))
        fun by(arch: String?, host: PkgCompat.Host?) = Packages.plan(emptyList(), index, arch, host).available.associateBy { it.name }
        val big = by("armv8m", PkgCompat.Host("2.0.1123", null, null, listOf("wifi", "sd")))
        assertEquals(Packages.State.AVAILABLE, big["calc"]!!.state)
        assertEquals(Packages.State.AVAILABLE, big["novad1"]!!.state)
        assertEquals(listOf(Packages.State.BLOCKED, "NEEDS_FEATURE", "needs the tunnel feature"),
                     big["tailnet"]!!.let { listOf(it.state, it.compat!!.kind, it.compat!!.tag) })
        assertTrue("features add tunnel" in big["tailnet"]!!.compat!!.why, "and says what to do")
        assertEquals(listOf(Packages.State.BLOCKED, "needs RPCortex 2.0.1300"), big["newer"]!!.let { listOf(it.state, it.compat!!.tag) })
        assertEquals(Packages.State.AVAILABLE, big["hello"]!!.state, "WebAssembly runs on every board")
        // An RP2040 cannot run the armv8m ones, and the page says so before the firmware's reasons.
        val small = by("armv6m", PkgCompat.Host("2.0.1123", null, null, emptyList<String>()))
        assertEquals(listOf(Packages.State.NOTFORBOARD, "arch"), small["novad1"]!!.let { listOf(it.state, it.compat!!.kind) })
        assertTrue("RP2350" in small["novad1"]!!.compat!!.why, "needs an RP2350")
        assertEquals(Packages.State.NOTFORBOARD, small["tailnet"]!!.state, "tailnet: the processor, not the feature, is what stops it")
        // The ESP32-S3: nothing here is built for it but WebAssembly.
        val esp = by("xtensa", PkgCompat.Host("2.0.1123", null, null, emptyList<String>()))
        assertEquals(Packages.State.NOTFORBOARD, esp["calc"]!!.state)
        assertTrue("ESP32-S3" in esp["calc"]!!.compat!!.why, esp["calc"]!!.compat!!.why)
        assertEquals(Packages.State.AVAILABLE, esp["hello"]!!.state)
        // No board known: nothing is offered.
        assertEquals(Packages.State.NOTFORBOARD, by(null, null)["calc"]!!.state)
        // Without the board's features, only the processor is checked.
        assertEquals(Packages.State.AVAILABLE, by("armv8m", null)["tailnet"]!!.state)
    }

    @Test fun `the plan, an upgrade this board cannot take waits and says why, replaced packages are named`() {
        val index = idx(
            RepoEntry("greet", "1.1", url = "g.app", arch = "armv6m", abi = "1.31"),
            RepoEntry("tailnet", "0.3", url = "t.app", arch = "armv8m", abi = "1.37", needs = "tunnel"),
            RepoEntry("comet", "2.0", url = "c.app", arch = "armv6m", abi = "1.37", replaces = "browse,ask"))
        val installed = listOf(Packages.Installed("greet", "1.0"), Packages.Installed("tailnet", "0.2"), Packages.Installed("browse", "1.0"))
        val p = Packages.plan(installed, index, "armv8m", PkgCompat.Host("2.0.1123", null, null, listOf("sd")))
        assertEquals(mapOf("browse" to Packages.State.UNLISTED, "greet" to Packages.State.UPGRADE, "tailnet" to Packages.State.WAITS),
                     p.rows.associate { it.name to it.state })
        assertEquals("needs the tunnel feature", p.rows.first { it.name == "tailnet" }.compat!!.tag)
        assertEquals("comet", p.rows.first { it.name == "browse" }.replacedBy!!.name)
        assertNull(p.rows.first { it.name == "greet" }.replacedBy)
        assertEquals(listOf("comet"), p.available.map { it.name }, "an installed package is not offered again")
        // The same board with the feature: it upgrades.
        val q = Packages.plan(installed, index, "armv8m", PkgCompat.Host("2.0.1123", null, null, listOf("sd", "tunnel")))
        assertEquals(Packages.State.UPGRADE, q.rows.first { it.name == "tailnet" }.state)
        // Once comet is installed nothing is left to replace.
        val r = Packages.plan(installed + Packages.Installed("comet", "2.0"), index, "armv8m", null)
        assertNull(r.rows.first { it.name == "browse" }.replacedBy)
    }

    @Test fun `the board's version, as the updater compares it`() {
        fun cmp(os: String, build: String) = Packages.deviceVersion(mapOf("os" to os, "build" to build))?.cmp
        assertEquals("2.0.640", cmp("v2.0.640-beta", "640"))
        assertEquals("2.05.635", cmp("v2.05-beta", "635"))
        assertEquals("2.0.0.483", cmp("v2.0.0", "483"))
        assertNull(Packages.deviceVersion(emptyMap()))
    }

    @Test fun `which processor a board runs, from HELLO or its name`() {
        assertEquals("armv8m", Repo.linkArch(mapOf("board" to "pico2_w")))
        assertEquals("armv6m", Repo.linkArch(mapOf("board" to "pico_w")))
        assertEquals("xtensa", Repo.linkArch(mapOf("board" to "anything", "arch" to "xtensa")), "HELLO's own word first")
        assertNull(Repo.linkArch(mapOf("board" to "mystery")))
    }

    @Test fun `format 3 builds are picked as the firmware picks them`() {
        val sha8 = "a".repeat(64)
        val e = RepoEntry("x", "1.0", url = "https://h/r/x.app", arch = "armv6m", sha256 = "b".repeat(64), size = 5,
                          builds = "armv8m:$sha8:77,wasm:${"c".repeat(64)}:9,bad:zz:1")
        assertEquals("armv8m", Repo.pickBuild(e, "armv8m")!!.target)
        assertEquals("https://h/r/armv8m/x.app", Repo.pickBuild(e, "armv8m")!!.url)
        assertEquals("armv6m", Repo.pickBuild(e, "armv6m")!!.target, "its own url is the armv6m build")
        assertEquals("wasm", Repo.pickBuild(e, "xtensa")!!.target)
        assertEquals("https://h/r/wasm/x.wasm", Repo.pickBuild(e, "xtensa")!!.url)
        assertEquals(77L, Repo.pickBuild(e, "armv8m")!!.size)
        assertNull(Repo.pickBuild(RepoEntry("y", url = "y.app", arch = "armv8m"), "armv6m"))
        assertFailsWith<RpcError> { Repo.buildFor(RepoEntry("y", url = "y.app", arch = "armv8m", base = "armv8m"), "armv6m") }
    }
}
