package app.novalabs.rpcstudio.link

/**
 * A small JSON reader, so the package index and the release lists are read the same way on a
 * computer (the tests) and on a phone, without leaning on a platform class. Objects are maps,
 * arrays lists, numbers Double, strings String, and null stays null.
 */
object Json {
    fun parse(text: String): Any? {
        val r = Reader(text)
        r.ws()
        val v = r.value()
        r.ws()
        if (r.i != text.length) r.fail("text after the value")
        return v
    }

    @Suppress("UNCHECKED_CAST")
    fun obj(text: String): Map<String, Any?> =
        parse(text) as? Map<String, Any?> ?: throw RpcError("that is not a JSON object")

    private class Reader(val s: String) {
        var i = 0
        fun fail(why: String): Nothing = throw RpcError("not valid JSON at ${i}: $why")
        fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }
        fun peek(): Char = if (i < s.length) s[i] else fail("it ends early")

        fun value(): Any? {
            return when (val c = peek()) {
                '{' -> obj()
                '[' -> arr()
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", null)
                else -> if (c == '-' || c.isDigit()) num() else fail("unexpected '$c'")
            }
        }

        fun lit(word: String, v: Any?): Any? {
            if (!s.startsWith(word, i)) fail("expected $word")
            i += word.length
            return v
        }

        fun num(): Double {
            val st = i
            if (peek() == '-') i++
            while (i < s.length && (s[i].isDigit() || s[i] in ".eE+-")) i++
            return s.substring(st, i).toDoubleOrNull() ?: fail("a number")
        }

        fun str(): String {
            i++                                   // the opening quote
            val sb = StringBuilder()
            while (true) {
                if (i >= s.length) fail("a string is not closed")
                val c = s[i++]
                when {
                    c == '"' -> return sb.toString()
                    c == '\\' -> {
                        if (i >= s.length) fail("a string is not closed")
                        when (val e = s[i++]) {
                            '"', '\\', '/' -> sb.append(e)
                            'b' -> sb.append('\b'); 'f' -> sb.append('\u000c')
                            'n' -> sb.append('\n'); 'r' -> sb.append('\r'); 't' -> sb.append('\t')
                            'u' -> {
                                if (i + 4 > s.length) fail("a short \\u escape")
                                sb.append(s.substring(i, i + 4).toIntOrNull(16)?.toChar() ?: fail("a bad \\u escape"))
                                i += 4
                            }
                            else -> fail("an unknown escape")
                        }
                    }
                    else -> sb.append(c)
                }
            }
        }

        fun arr(): List<Any?> {
            i++
            val out = ArrayList<Any?>()
            ws()
            if (peek() == ']') { i++; return out }
            while (true) {
                ws(); out.add(value()); ws()
                when (peek()) { ',' -> i++; ']' -> { i++; return out }; else -> fail("expected , or ]") }
            }
        }

        fun obj(): Map<String, Any?> {
            i++
            val out = LinkedHashMap<String, Any?>()
            ws()
            if (peek() == '}') { i++; return out }
            while (true) {
                ws()
                if (peek() != '"') fail("expected a key")
                val k = str()
                ws()
                if (peek() != ':') fail("expected :")
                i++; ws()
                out[k] = value(); ws()
                when (peek()) { ',' -> i++; '}' -> { i++; return out }; else -> fail("expected , or }") }
            }
        }
    }
}
