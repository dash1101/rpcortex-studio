package app.novalabs.rpcstudio.link

/**
 * Packages: what the board has against the v2 repository index, with the device's own version
 * comparison (`pkg upgrade`'s), compatibility before a download, and installs and removals with
 * sudo. A port of web/js/pkgs.js, so the phone and the desktop app say the same thing about the
 * same board.
 *
 * Everything is downloaded on the phone, checked against the index's SHA-256 and sent to the board,
 * so a board with no Wi-Fi is kept up to date the same way.
 */
object Packages {
    data class Installed(val name: String, val ver: String)
    data class InstalledList(val os: String?, val board: String?, val list: List<Installed>)

    /** What a version looks like to the updater: `os=v2.0.640-beta build=640` is 2.0.640. */
    data class DeviceVersion(val display: String, val cmp: String, val build: Int, val newScheme: Boolean)

    /** version.js deviceVersion(): vMAJOR.MINOR.BUILD is its own comparable form; the older
     *  vMAJOR.ITER forms get the build appended. Null when the board did not say what it runs. */
    fun deviceVersion(hello: Map<String, String>): DeviceVersion? {
        val os = (hello["os"] ?: "").trim()
        val build = (hello["build"] ?: "").trim()
        if (os.isEmpty()) return null
        var num = os.replace(Regex("^[vV]"), "")
        val dash = num.indexOf('-')
        if (dash >= 0) num = num.substring(0, dash)
        val newScheme = build.isNotEmpty() && (num == build || num.endsWith(".$build"))
        val cmp = if (build.isNotEmpty() && !newScheme) "$num.$build" else num
        return DeviceVersion(os, cmp, build.toIntOrNull() ?: 0, newScheme)
    }

    /** `_pkgs` is the machine-readable list: PKGS_BEGIN, OS:<ver>:<board>, PKG:<name>:<ver>,
     *  PKGS_END. `pkg list` is the person's, read only when the firmware has no `_pkgs`. */
    fun parseInstalled(text: String): InstalledList {
        val t = Ansi.strip(text)
        var os: String? = null; var board: String? = null
        val list = ArrayList<Installed>()
        if ("PKGS_BEGIN" in t) {
            for (raw in t.split(Regex("\r?\n"))) {
                val line = raw.trim()
                if (line.startsWith("OS:")) {
                    val p = line.split(":"); os = p.getOrNull(1)?.ifEmpty { null }; board = p.getOrNull(2)?.ifEmpty { null }
                } else if (line.startsWith("PKG:")) {
                    val p = line.split(":")
                    if (p.getOrNull(1).orEmpty().isNotEmpty()) list.add(Installed(p[1], p.drop(2).joinToString(":")))
                }
            }
            return InstalledList(os, board, list)
        }
        for (raw in t.split(Regex("\r?\n"))) {
            val m = Regex("^\\s{2,}(\\S+)\\s+(\\S+)\\s*$").find(raw) ?: continue
            list.add(Installed(m.groupValues[1], m.groupValues[2]))
        }
        return InstalledList(null, null, list)
    }

    fun readInstalled(d: Device): InstalledList {
        val r = d.exec("_pkgs")
        if (r.rc == 0 && "PKGS_BEGIN" in r.text) return parseInstalled(r.text)
        return parseInstalled(d.exec("pkg list").text)
    }

    /** What the board says about itself that a package can need: its version as the updater
     *  compares it, and its features from the `Features:` line of `ver`. The package API is not
     *  shown to a host by any firmware yet, so it stays unknown and the API check is not made (the
     *  loader still makes it). Anything the board does not say is null, and no check needs it. */
    fun readHost(d: Device): PkgCompat.Host {
        val v = deviceVersion(d.hello)
        var features: List<String>? = null
        try {
            val r = d.exec("ver")
            if (r.rc == 0) features = PkgCompat.parseFeatures(r.text)
        } catch (_: LinkError) { /* firmware that has no ver, or a busy link: not known */ }
        return PkgCompat.Host(v?.cmp, null, null, features)
    }

    /** { ok, kind, why, tag }: `why` is the sentence, `tag` the short form for a list. */
    data class Compat(val ok: Boolean, val kind: String, val why: String = "", val tag: String = "",
                      val what: String = "")

    private val ARCH_NAME = mapOf("armv6m" to "the Pico and Pico W", "armv8m" to "the Pico 2 and Pico 2 W",
                                  "xtensa" to "the ESP32-S3")

    /** Whether this board can run [e], and if not, why, before anything is downloaded: the
     *  processor first (a build it runs), then what the entry needs of the firmware, the order
     *  `pkg` uses. Without [arch] nothing is known. */
    fun entryCompat(e: RepoEntry, arch: String?, host: PkgCompat.Host?): Compat {
        if (arch == null) return Compat(false, "unknown-arch", "Connect a board first, so what it runs is known.", "connect first")
        val build = if (e.isMulti) Repo.pickBuild(e, arch) else if (Repo.runsOn(e, arch)) RepoBuild("", e.url, "", 0) else null
        if (build == null) {
            val small = e.arch == "armv8m" && arch == "armv6m"
            return Compat(false, "arch",
                if (small) "Needs an RP2350 (Pico 2 or Pico 2 W); this board is an RP2040."
                else "Not built for ${ARCH_NAME[arch] ?: arch}.",
                if (small) "needs an RP2350" else "not for this board")
        }
        val c = PkgCompat.check(e, build.url == e.url, host)
        if (c.code == PkgCompat.Code.OK) return Compat(true, "ok")
        return Compat(false, c.code.name, PkgCompat.explain(e, c, host, esp = arch == "xtensa"), PkgCompat.tag(c), c.what)
    }

    enum class State { UPGRADE, WAITS, CURRENT, NEWER, ELSEWHERE, UNLISTED, AVAILABLE, BLOCKED, NOTFORBOARD }

    /** One row: an installed package (with its [installed] version) or one the index offers. */
    data class Row(val name: String, val installed: String?, val entry: RepoEntry?, val state: State,
                   val compat: Compat?, val replacedBy: RepoEntry? = null)

    data class Plan(val rows: List<Row>, val available: List<Row>)

    private fun entryFor(index: List<RepoEntry>, name: String, arch: String): RepoEntry? =
        try { Repo.choose(index, name, arch) } catch (_: RpcError) { null }

    /** The entries of the index that install over [name] (their `replaces` lists it). */
    private fun replacedBy(index: List<RepoEntry>, name: String, have: Set<String>): RepoEntry? {
        val n = name.lowercase()
        for (e in index) {
            if (e.name.lowercase() in have) continue
            if (PkgCompat.words(e.replaces).any { it.lowercase() == n }) return e
        }
        return null
    }

    /**
     * One row per installed package, and the rest of the index after them:
     *
     *   UPGRADE      the index has a newer version this board can run
     *   WAITS        a newer version this board cannot run yet (a newer RPCortex, or a feature the
     *                image lacks): `compat` says
     *   CURRENT / NEWER   the same version / the board has a newer one (a build of its own)
     *   ELSEWHERE    the index has it, but not for this board's processor
     *   UNLISTED     the index does not have it (a built-in package, or another repository)
     *   AVAILABLE    not installed, and can be
     *   BLOCKED      not installed, and this board cannot run it for a reason other than its processor
     *   NOTFORBOARD  not installed, and built for another processor
     *
     * [host] is [readHost]'s; without it only the processor is checked.
     */
    fun plan(installed: List<Installed>, index: List<RepoEntry>, arch: String?, host: PkgCompat.Host? = null): Plan {
        val have = installed.map { it.name.lowercase() }.toSet()
        val rows = ArrayList<Row>()
        for (p in installed) {
            val entry = if (arch != null) entryFor(index, p.name, arch) else null
            val any = index.firstOrNull { it.name.equals(p.name, ignoreCase = true) }
            var state: State; var compat: Compat? = null
            if (any == null) state = State.UNLISTED
            else if (entry == null) state = State.ELSEWHERE
            else {
                val c = Parse.versionCmp(entry.ver, p.ver)
                state = if (c > 0) State.UPGRADE else if (c == 0) State.CURRENT else State.NEWER
                if (state == State.UPGRADE) {
                    compat = entryCompat(entry, arch, host)
                    if (!compat.ok) state = State.WAITS
                }
            }
            rows.add(Row(p.name, p.ver, entry ?: any, state, compat, replacedBy(index, p.name, have)))
        }
        val seen = HashSet<String>()
        val available = ArrayList<Row>()
        for (e in index) {
            val k = e.name.lowercase()
            if (k in have || !seen.add(k)) continue
            val entry = if (arch != null) entryFor(index, e.name, arch) else null
            val compat = entryCompat(entry ?: e, arch, host)
            val state = if (compat.ok) State.AVAILABLE
                        else if (compat.kind == "arch" || compat.kind == "unknown-arch") State.NOTFORBOARD else State.BLOCKED
            available.add(Row(e.name, null, entry ?: e, state, compat))
        }
        rows.sortBy { it.name.lowercase() }
        available.sortBy { it.name.lowercase() }
        return Plan(rows, available)
    }

    /** Where a package waits on the board while it is installed: /tmp/<name>.app. */
    fun tempPath(name: String): String {
        val base = name.replace(Regex("\\.app$", RegexOption.IGNORE_CASE), "").replace(Regex("[^A-Za-z0-9_.-]"), "_").take(40)
            .ifEmpty { "package" }
        return "/tmp/$base.app"
    }

    /** Send [data] to the board and install it. Returns the board's own answer (rc and text);
     *  the copy in /tmp is removed afterwards. */
    fun install(d: Device, data: ByteArray, name: String, progress: ((Long, Long) -> Unit)? = null): ExecResult {
        val tmp = tempPath(name)
        d.put(data, tmp, progress)
        try {
            return d.exec(d.sudoLine("pkg install " + quote(tmp)), timeoutMs = 300_000)
        } finally {
            try { d.exec("rm " + quote(tmp)) } catch (_: RpcError) { /* it is in /tmp, emptied at boot */ }
        }
    }

    fun remove(d: Device, name: String): ExecResult {
        val r = d.exec(d.sudoLine("pkg remove " + quote(name)))
        if (r.rc != 0) throw RpcError(r.text.trim().ifEmpty { "pkg remove $name failed" })
        return r
    }
}
