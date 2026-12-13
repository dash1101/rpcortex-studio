package app.novalabs.rpcstudio.term

import app.novalabs.rpcstudio.link.DeviceGone
import app.novalabs.rpcstudio.link.Transport

/**
 * A [Terminal] fed by a [Transport]: a reader thread pushes what arrives into the screen, and
 * [send] writes what the person types. What the program asks the terminal (cursor position, device
 * attributes) is answered on the same line, so a board's full-screen apps find the window size by
 * asking where the cursor ends up (os/shell/tuiterm.cpp) and get the real one.
 *
 * Reads and writes of [term] go under `synchronized(term)`; [onChange] runs on the reader thread,
 * once per batch of bytes, so a view only has to invalidate.
 */
class TerminalSession(
    val transport: Transport,
    cols: Int = 80, rows: Int = 24,
    /** Tell the far end the window changed (an SSH window-change); null on a plain serial console. */
    private val remoteResize: ((Int, Int) -> Unit)? = null,
    scrollback: Int = 2000,
) : AutoCloseable {
    val term = Terminal(cols, rows, scrollback)
    @Volatile var ended: String? = null; private set
    @Volatile var onChange: (() -> Unit)? = null
    @Volatile var onEnd: ((String) -> Unit)? = null
    private val reader: Thread
    @Volatile private var closing = false
    @Volatile var bytesIn = 0L; private set

    init {
        term.onReply = { b -> write(b) }
        reader = Thread({ pump() }, "terminal-reader").also { it.isDaemon = true; it.start() }
    }

    private fun pump() {
        try {
            while (!closing) {
                val b = transport.read(100)
                if (b.isEmpty()) continue
                synchronized(term) { term.feed(b) }
                bytesIn += b.size
                onChange?.invoke()
            }
        } catch (e: DeviceGone) {
            finish("The connection closed.")
        } catch (e: Exception) {
            finish(e.message ?: e.toString())
        }
    }

    private fun finish(why: String) {
        if (closing) return
        ended = why
        onEnd?.invoke(why)
        onChange?.invoke()
    }

    fun send(bytes: ByteArray) {
        if (bytes.isNotEmpty()) write(bytes)
    }

    fun sendKey(k: Keys.Key, modifiers: Int = 0) = send(synchronized(term) { Keys.key(k, term, modifiers) })
    fun sendChar(c: Int, modifiers: Int = 0) = send(Keys.char(c, modifiers))
    fun sendText(text: String) = send(Keys.text(text))
    fun paste(text: String) = send(synchronized(term) { Keys.paste(text, term) })

    private val writeLock = Any()
    private fun write(b: ByteArray) {
        if (ended != null) return
        try { synchronized(writeLock) { transport.write(b) } } catch (e: DeviceGone) { finish("The connection closed.") }
        catch (e: Exception) { finish(e.message ?: e.toString()) }
    }

    fun resize(cols: Int, rows: Int) {
        if (cols < 1 || rows < 1) return
        val changed = synchronized(term) { val c = cols != term.cols || rows != term.rows; term.resize(cols, rows); c }
        if (changed) { try { remoteResize?.invoke(cols, rows) } catch (_: Exception) { }; onChange?.invoke() }
    }

    /** Stop reading and let the transport go on being used (a console that goes back to link mode). */
    fun detach(): Transport {
        closing = true
        reader.join(1000)
        return transport
    }

    override fun close() {
        closing = true
        try { transport.close() } catch (_: Exception) { }
        reader.interrupt()
    }
}
