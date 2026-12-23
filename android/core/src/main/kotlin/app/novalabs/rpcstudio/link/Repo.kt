package app.novalabs.rpcstudio.link

import java.net.URI

/**
 * The package repository, read on the phone: the same index the board's `pkg` reads
 * (os/shell/pkgrepo.cpp), the same rule for which processor runs what, and the same check before
 * anything is installed. A port of web/js/repo.js.
 */
data class RepoEntry(
    val name: String, val ver: String = "", val desc: String = "", val url: String = "",
    val sha256: String = "", val arch: String = "", val kind: String = "", val size: Long = 0,
    val abi: String = "",
    /** Index format 3: url/sha256/size are the build for [base], and [builds] lists the others
     *  ("target:sha256:size,..."). */
    val base: String = "", val builds: String = "",
    val minos: String = "", val needs: String = "", val replaces: String = "",
) {
    /** An entry in format 3: one package, a build per target. */
    val isMulti: Boolean get() = builds.isNotEmpty() || base.isNotEmpty()
}

/** One build of a package a board can install. */
data class RepoBuild(val target: String, val url: String, val sha256: String, val size: Long)

object Repo {
    const val DEFAULT = "https://raw.githubusercontent.com/dash1101/RPCortex-repo/main/repo-v2/index.json"
    private const val TARGET_MAX = 7           // RepoBuild.target is char[8] on the device

    private val BOARD_ARCH = mapOf("pico2_w" to "armv8m", "pico2" to "armv8m", "pico_w" to "armv6m", "pico" to "armv6m",
                                   "esp32s3" to "xtensa", "phylax_d2" to "armv8m")

    /** What a board's name says it runs, for firmware whose HELLO does not name it. */
    fun boardArch(board: String?): String? {
        if (board.isNullOrEmpty()) return null
        val b = board.lowercase()
        BOARD_ARCH[b]?.let { return it }
        if ("rp2350" in b || b.startsWith("pico2")) return "armv8m"
        if ("rp2040" in b || b.startsWith("pico")) return "armv6m"
        if ("esp32" in b) return "xtensa"
        return null
    }

    /** What the board runs: HELLO says (arch=), or the board's name. */
    fun linkArch(hello: Map<String, String>): String? {
        val said = hello["arch"]
        return if (said == "armv6m" || said == "armv8m" || said == "xtensa") said else boardArch(hello["board"])
    }

    /** arch_runs_here() in pkgrepo.cpp: a comma-separated list, unstated means allowed, ARMv8-M
     *  Baseline runs ARMv6-M code but not the reverse, and a WebAssembly app runs on every board. */
    fun archRunsHere(arch: String?, mine: String?): Boolean {
        if (arch == null || arch.isBlank()) return true
        return arch.split(",").map { it.trim() }.filter { it.isNotEmpty() }
            .any { it == mine || it == "wasm" || (mine == "armv8m" && it == "armv6m") }
    }

    /** fatapp.rank: 3 the board's own processor, 2 armv6m on an armv8m board, 1 WebAssembly
     *  (every board, through the wasm package), 0 not at all. */
    fun rank(target: String, arch: String?): Int = when {
        target == arch -> 3
        target == "armv6m" && arch == "armv8m" -> 2
        target == "wasm" -> 1
        else -> 0
    }

    fun parseIndex(text: String, base: String? = null): List<RepoEntry> = parseIndex(Json.obj(text), base)

    @Suppress("UNCHECKED_CAST")
    fun parseIndex(doc: Map<String, Any?>, base: String? = null): List<RepoEntry> {
        val list = doc["packages"] as? List<Any?> ?: throw RpcError("that is not a package index (no package list)")
        fun s(m: Map<String, Any?>, k: String): String = (m[k] as? String) ?: ""
        return list.mapNotNull { it as? Map<String, Any?> }.filter { s(it, "name").isNotEmpty() && s(it, "url").isNotEmpty() }
            .map { p ->
                val b = s(p, "base")
                RepoEntry(
                    name = s(p, "name"), ver = s(p, "ver").ifEmpty { s(p, "version") }, desc = s(p, "desc"),
                    url = if (base != null) URI(base).resolve(s(p, "url")).toString() else s(p, "url"),
                    sha256 = s(p, "sha256").lowercase(), arch = s(p, "arch"), kind = s(p, "kind"),
                    size = (p["size"] as? Double)?.toLong() ?: 0, abi = s(p, "abi"),
                    // A base too long for the device's buffer is dropped there, so it is here.
                    base = if (b.length > TARGET_MAX) "" else b, builds = s(p, "builds"),
                    minos = s(p, "minos"), needs = s(p, "needs"), replaces = s(p, "replaces"),
                )
            }
    }

    /** <directory of url>/<target>/<file name of url>, .app, or .wasm for wasm. */
    fun buildUrl(url: String, target: String): String {
        val cut = url.lastIndexOf('/') + 1
        val file = url.substring(cut); val dot = file.lastIndexOf('.')
        return url.substring(0, cut) + target + "/" + (if (dot >= 0) file.substring(0, dot) else file) +
            if (target == "wasm") ".wasm" else ".app"
    }

    /** repo_pick_build(): the build of [e] a board whose processor is [arch] installs, or null when
     *  none runs there. Its own processor's first, then armv6m on an armv8m board, then WebAssembly.
     *  The entry's own url counts only when the package is offered to this board; on a tie it wins,
     *  then the earlier build. A malformed item in `builds` is skipped and the rest still count. */
    fun pickBuild(e: RepoEntry, arch: String?, baseOffered: Boolean = archRunsHere(e.arch, arch)): RepoBuild? {
        var best: RepoBuild? = null; var score = 0
        if (baseOffered) {
            val base = e.base.ifEmpty { if (e.arch == "wasm") "wasm" else "armv6m" }
            val r = rank(base, arch)
            if (r > 0) { best = RepoBuild(base, e.url, e.sha256, e.size); score = r }
        }
        for (item in e.builds.split(",")) {
            val c1 = item.indexOf(':'); val c2 = if (c1 < 0) -1 else item.indexOf(':', c1 + 1)
            if (c2 < 0) continue
            val target = item.substring(0, c1); val sha = item.substring(c1 + 1, c2)
            if (target.isEmpty() || target.length > TARGET_MAX || !Regex("^[0-9a-f]{64}$").matches(sha)) continue
            val r = rank(target, arch)
            if (r > score) {
                val size = Regex("^[0-9]*").find(item.substring(c2 + 1))?.value?.toLongOrNull() ?: 0
                best = RepoBuild(target, buildUrl(e.url, target), sha, size); score = r
            }
        }
        return best
    }

    /** Whether [e] has a build a board running [arch] can install. */
    fun runsOn(e: RepoEntry, arch: String?): Boolean =
        if (e.isMulti) pickBuild(e, arch) != null else archRunsHere(e.arch, arch)

    /** The build to download for this board: a format-1 entry is its own url as before; a format-3
     *  one, the build [pickBuild] chose. Throws the device's refusal when nothing runs here. */
    fun buildFor(e: RepoEntry, arch: String?): RepoBuild {
        if (!e.isMulti || arch == null) return RepoBuild(e.base.ifEmpty { e.arch.ifEmpty { "armv6m" } }, e.url, e.sha256, e.size)
        return pickBuild(e, arch) ?: throw RpcError("${e.name} is built for ${e.arch}; this board is $arch.")
    }

    /** Names match case-insensitively, as on the device. An entry built for this architecture is
     *  preferred, then any entry that runs here. */
    fun choose(list: List<RepoEntry>, name: String, arch: String?): RepoEntry {
        val same = list.filter { it.name.equals(name, ignoreCase = true) }
        if (same.isEmpty()) throw RpcError("No package called '$name'.")
        if (arch == null) return same[0]
        same.firstOrNull { p -> p.arch.split(",").map { it.trim() }.contains(arch) && runsOn(p, arch) }?.let { return it }
        same.firstOrNull { runsOn(it, arch) }?.let { return it }
        throw RpcError("${same[0].name} is built for ${same[0].arch}; this board is $arch.")
    }

    /** The bytes, refused unless they match the index's SHA-256 (when it publishes one). */
    fun verify(name: String, data: ByteArray, sha256: String): Boolean {
        if (sha256.isEmpty()) return false
        val have = sha256Hex(data)
        if (have != sha256) throw DigestMismatch(
            "Checksum mismatch: the download of $name does not match the index (expected $sha256, received $have). Nothing was installed.")
        return true
    }
}
