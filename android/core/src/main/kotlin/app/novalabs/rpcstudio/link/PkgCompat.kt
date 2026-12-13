package app.novalabs.rpcstudio.link

/**
 * Can this board run a package the repository lists, before anything is downloaded?
 *
 * os/core/pkgcompat.cpp in the firmware, step for step, as web/js/pkgcompat.js ports it, with the
 * same cases (os/host/pkgcompat_test.cpp; PkgCompatTest). An entry can say three things about what
 * it needs besides the processor:
 *
 *   minos  "2.0.1130"     the oldest RPCortex it runs on (MAJOR.MINOR.BUILD, as the board compares it)
 *   needs  "tunnel,tabs"  firmware features it cannot work without, by the names `ver` uses
 *   abi    "1.37"         the package API its build was made against; a newer minor, or another
 *                         major, is refused by the loader
 */
object PkgCompat {
    enum class Code { OK, NEEDS_OS, NEEDS_API, NEEDS_FEATURE }

    data class Verdict(val code: Code, val what: String = "")

    /**
     * What the board says about itself. Null is "not said", and a check that needs it is not made,
     * since a refusal that cannot be shown is worse than the board's own, later one: [os] null skips
     * minos, [apiMajor] null skips abi, [features] null skips needs.
     */
    data class Host(val os: String?, val apiMajor: Int?, val apiMinor: Int?, val features: List<String>?) {
        constructor(os: String?, apiMajor: Int?, apiMinor: Int?, features: String) :
            this(os, apiMajor, apiMinor, words(features))
    }

    data class Abi(val major: Int, val minor: Int)

    /** "1.37" to 1 and 37. Null for anything else ("rpc 1.0", a WebAssembly entry's): digits only,
     *  each part at most 9999, exactly one dot. */
    fun parseAbi(s: String?): Abi? {
        val m = Regex("^([0-9]+)\\.([0-9]+)$").find(s ?: "") ?: return null
        val major = m.groupValues[1].toBigInteger(); val minor = m.groupValues[2].toBigInteger()
        val max = 9999.toBigInteger()
        if (major > max || minor > max) return null
        return Abi(major.toInt(), minor.toInt())
    }

    /** The words of a list separated by spaces or commas. */
    fun words(list: String?): List<String> = (list ?: "").split(Regex("[ ,]+")).filter { it.isNotEmpty() }

    /** pkgcompat_check(). [basePicked]: the build this board would download is the entry's own url,
     *  the one `abi` describes; for another build the loader checks the header. */
    fun check(e: RepoEntry?, basePicked: Boolean, h: Host?): Verdict {
        if (e == null || h == null) return Verdict(Code.OK)
        if (e.minos.isNotEmpty() && h.os != null && Parse.versionCmp(e.minos, h.os) > 0) {
            return Verdict(Code.NEEDS_OS, e.minos)
        }
        val abi = parseAbi(e.abi)
        if (basePicked && abi != null && h.apiMajor != null &&
            (abi.major != h.apiMajor || abi.minor > (h.apiMinor ?: 0))) {
            return Verdict(Code.NEEDS_API, e.abi)
        }
        val have = h.features
        if (have != null) {
            for (w in words(e.needs)) if (w !in have) return Verdict(Code.NEEDS_FEATURE, w)
        }
        return Verdict(Code.OK)
    }

    /** repo_compat_tag(): the short form, for a list. */
    fun tag(c: Verdict): String = when (c.code) {
        Code.NEEDS_OS -> "needs RPCortex ${c.what}"
        Code.NEEDS_API -> "needs newer firmware"
        Code.NEEDS_FEATURE -> "needs the ${c.what} feature"
        Code.OK -> ""
    }

    /** repo_compat_explain(): what to do about it, for a person. [esp]: on the ESP32-S3 no image has
     *  the missing feature yet, so there is no `features add`. */
    fun explain(e: RepoEntry, c: Verdict, h: Host?, esp: Boolean = false): String {
        val name = "${e.name} ${e.ver}".trim()
        return when (c.code) {
            Code.NEEDS_OS ->
                "$name needs RPCortex ${c.what} or later; this board runs ${h?.os ?: "an older one"}. " +
                "Update the firmware first, then install it."
            Code.NEEDS_API -> {
                val have = if (h?.apiMajor != null) "${h.apiMajor}.${h.apiMinor ?: 0}" else "an older one"
                "$name is built for package API ${c.what}; this firmware has $have. Update the firmware first, then install it."
            }
            Code.NEEDS_FEATURE ->
                "${e.name} needs the '${c.what}' feature, which this image was built without. " +
                (if (esp) "No ESP32-S3 image has it yet."
                 else "On the board, 'sudo features add ${c.what}' switches to a published image with it.")
            Code.OK -> ""
        }
    }

    /** The features a board lists, from the text of `ver`: a line "Features: wifi ssh sd" or
     *  "Features: wifi ssh  (custom image: x)". "none" is an empty list. Null when there is no such
     *  line (firmware that does not say). */
    fun parseFeatures(verText: String?): List<String>? {
        val clean = Ansi.strip(verText ?: "").replace("\r", "")
        val m = Regex("^\\s*Features:\\s*(.*?)\\s*$", RegexOption.MULTILINE).find(clean) ?: return null
        val list = words(m.groupValues[1].replace(Regex("\\s*\\(custom image:[^)]*\\)\\s*$"), ""))
        return if (list.size == 1 && list[0] == "none") emptyList() else list
    }
}
